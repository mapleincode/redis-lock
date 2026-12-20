# wm-redis-locks

基于 [ioredis](https://github.com/luin/ioredis) 的 Redis 分布式锁，使用 `SET NX EX` 原子加锁，并以 UUID 持有者标识保证释放 / 续期安全。

## 特性

- `SET key token NX EX timeout` 单命令原子加锁，无 `INCR + EXPIRE` 两步竞态
- 加锁成功后在实例内存储 UUID 持有者标识（`lockToken`）
- 释放 / 续期通过 Lua 脚本比对持有者标识，**不会误删或续期其他客户端的锁**
- 兼容历史遗留的无过期时间 key：竞争失败时检测到 `TTL = -1` 会补设过期时间，防止永久锁
- 内置竞争重试计数（`defaultExpireTimes`，默认 20 次）

## 安装

```bash
npm install wm-redis-locks --save
```

## 快速开始

```javascript
const Redis = require('ioredis');
const RedisLock = require('wm-redis-locks').default;
// TypeScript: import RedisLock from 'wm-redis-locks';

const redis = new Redis({ host: 'localhost', port: 6379 });

// timeout 为锁的过期时间（秒）
const lock = new RedisLock(redis, 'my-resource-lock', 30);

async function main() {
  const locked = await lock.lock();
  if (!locked) {
    // 未抢到锁，稍后重试
    return;
  }

  try {
    // 执行业务逻辑……
    // 长任务可定期续期（自动使用加锁时存储的 UUID）
    await lock.holdover();
  } finally {
    // 释放锁（自动使用加锁时存储的 UUID，仅删除自己持有的锁）
    await lock.cleanLock();
  }
}
```

## API

### `new RedisLock(redis, key, timeout, options?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `redis` | `ioredis.Redis` | ioredis 实例 |
| `key` | `string` | 锁的 Redis key |
| `timeout` | `number` | 锁过期时间（秒） |
| `options.defaultExpireTimes` | `number` | 竞争失败后的重试计数阈值，默认 `20` |

### `lock(): Promise<boolean>`

原子加锁。成功时生成 UUID 存入 `lockToken` 并返回 `true`；失败返回 `false`。
连续失败达到 `defaultExpireTimes` 次后会检查锁的 TTL：若 key 已不存在则不做处理；若 key 无过期时间（历史遗留永久锁），补设 `timeout` 过期时间。

### `holdover(token?): Promise<void>`

续期锁（重新设置 `timeout` 过期时间）。

- 传入 `token` 或使用本实例加锁时存储的 UUID：经 Lua 比对持有者标识，**匹配才续期**，不会为其他客户端的锁续期；
- **无任何持有者标识时保留旧行为（无条件 `EXPIRE`）**，可能为他人的锁续期，请尽快传入 token。

### `cleanLock(token?): Promise<void>`

释放锁。

- 传入 `token` 或使用本实例加锁时存储的 UUID：经 Lua 比对持有者标识，**匹配才删除**，不会误删其他客户端的锁；
- **无任何持有者标识时保留旧行为（无条件 `DEL`）**，可能误删他人的锁，请尽快传入 token。

### 属性

- `lockToken`：本实例最近一次成功加锁生成的 UUID（释放后清空为 `null`）
- `expireTimes`：当前竞争重试计数
- `defaultExpireTimes`：重试计数阈值

## 跨实例 / 跨进程传递 token

`lockToken` 只存在于加锁的实例内。若需要在另一个实例或进程中释放 / 续期，请显式传递 token：

```javascript
const token = lock.lockToken; // 加锁成功后获取
// ……将 token 传递给其他实例 / 进程
await otherLock.cleanLock(token);
await otherLock.holdover(token);
```

## 注意事项

- 锁的 value 是 UUID 持有者标识，**不要**再用 `GET` 值做业务判断。
- 无 token 的无条件释放 / 续期仅为向后兼容保留，存在误删 / 误续期他人锁的风险，新代码请务必使用带持有者标识的路径。
- 业务执行时间可能超过 `timeout` 时，请定期调用 `holdover()` 续期，避免锁提前过期被他人抢占。
- 该锁为单 Redis 实例方案，不适用于 Redis 主从切换等极端场景下的强一致需求。

## License

ISC