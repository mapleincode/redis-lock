/*
 * @Author: maple
 * @Date: 2019-12-11 15:59:07
 * @LastEditors: maple
 * @LastEditTime: 2022-08-17 11:36:48
 */
import { Redis } from 'ioredis';
import { randomUUID } from 'crypto';

interface options {
  defaultExpireTimes?: number
}

// 仅当持有者标识匹配时才删除锁，避免误删其他客户端的锁
const CLEAN_LOCK_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
// 仅当持有者标识匹配时才续期，避免为其他客户端的锁续期
const HOLDOVER_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end";

export default class RedisLock {
  private readonly redis: Redis;
  private readonly _key: string;
  private readonly _timeout: number;
  private expireTimes: number;
  private readonly defaultExpireTimes: number;
  // 当前实例成功加锁时生成的持有者标识（UUID），用于安全释放/续期
  private lockToken: string | null;

  constructor (redis: Redis, key: string, timeout: number, options?: options) {
    this.redis = redis;
    this._key = key;
    this._timeout = timeout;

    this.expireTimes = 0;
    this.lockToken = null;

    const defaultExpireTimes = options?.defaultExpireTimes;
    this.defaultExpireTimes = defaultExpireTimes != null ? defaultExpireTimes : 20;
  }

  async lock (): Promise<boolean> {
    const token = randomUUID();
    // SET key token NX EX timeout 单命令原子加锁，避免 INCR + EXPIRE 两步操作的竞态风险
    const result = await this.redis.set(this._key, token, 'EX', this._timeout, 'NX');

    if (result === 'OK') {
      this.lockToken = token;
      this.expireTimes = this.defaultExpireTimes;
      return true;
    } else if (this.expireTimes-- <= 0) {
      // expireTimes 如果小于 0 ，说明次数已使用完，可以再次检查 sll。
      const ttl = await this.redis.ttl(this._key);
      if (ttl === -2) {
        // do nothing
        // key 不存在
      } else if (ttl === -1) {
        // 兼容历史遗留的无过期时间的 key，补设过期时间防止永久锁
        await this.redis.expire(this._key, this._timeout);
      }

      this.expireTimes = this.defaultExpireTimes; // 设置 20 次等待
      return false;
    }

    return false;
  }

  /**
   * 续期锁。优先使用持有者标识（参数或加锁时存储的 UUID）经 Lua 比对后续期，
   * 不会为其他客户端的锁续期。
   * 警示：无任何持有者标识时保留旧行为（无条件续期），可能为他人的锁续期，请尽快传入 token。
   * @param token 可选，持有者标识；不传则使用本实例加锁时存储的标识
   */
  async holdover (token?: string): Promise<void> {
    const holder = token != null ? token : this.lockToken;

    if (holder != null) {
      await this.redis.eval(HOLDOVER_SCRIPT, 1, this._key, holder, this._timeout);
    } else {
      // 警示：无持有者标识时无条件续期（向后兼容旧行为），可能为其他客户端的锁续期
      await this.redis.expire(this._key, this._timeout);
    }
    this.expireTimes++; // 延续次数
  }

  /**
   * 释放锁。优先使用持有者标识（参数或加锁时存储的 UUID）经 Lua 比对后删除，
   * 不会误删其他客户端的锁。
   * 警示：无任何持有者标识时保留旧行为（无条件 DEL），可能误删他人的锁，请尽快传入 token。
   * @param token 可选，持有者标识；不传则使用本实例加锁时存储的标识
   */
  async cleanLock (token?: string): Promise<void> {
    this.expireTimes = 0; // 防止因为 key 删除成功但是报错，而使 expireTimes 一直为 true
    const holder = token != null ? token : this.lockToken;

    if (holder != null) {
      await this.redis.eval(CLEAN_LOCK_SCRIPT, 1, this._key, holder);
      this.lockToken = null;
    } else {
      // 警示：无持有者标识时无条件删除（向后兼容旧行为），可能误删其他客户端的锁
      await this.redis.del(this._key);
    }
  }
}