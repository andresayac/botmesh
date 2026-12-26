/**
 * Lua scripts of RedisSessionStore (internal), and the two the layout migration copies a
 * session with. Exported so the in-memory test fake can dispatch on their text.
 *
 * A session is ONE hash: the field `token` is its owner token and every record is the field
 * `r:<key>`. One key means one slot, so the scripts are Redis Cluster safe in both layouts.
 */

/** Raise the owner token. KEYS[1] = session. Returns the new token. */
export const SESSION_CLAIM_SCRIPT = `
return redis.call('hincrby', KEYS[1], 'token', 1)
`

/** Read records. KEYS[1] = session; ARGV = keys. Returns one value or nil per key. */
export const SESSION_READ_SCRIPT = `
local out = {}
for i = 1, #ARGV do out[i] = redis.call('hget', KEYS[1], 'r:' .. ARGV[i]) end
return out
`

/** List record keys. KEYS[1] = session; ARGV[1] = prefix. */
export const SESSION_KEYS_SCRIPT = `
local out = {}
local want = 'r:' .. ARGV[1]
for _, field in ipairs(redis.call('hkeys', KEYS[1])) do
  if string.sub(field, 1, #want) == want then out[#out + 1] = string.sub(field, 3) end
end
return out
`

/**
 * Fenced write. KEYS[1] = session; ARGV[1] = token; ARGV[2] = number of deleted keys, which
 * follow; the rest is key, value, key, value… Returns 1, or 0 when the token is not current.
 */
export const SESSION_WRITE_SCRIPT = `
if redis.call('hget', KEYS[1], 'token') ~= ARGV[1] then return 0 end
local first = 3 + tonumber(ARGV[2])
for i = 3, first - 1 do redis.call('hdel', KEYS[1], 'r:' .. ARGV[i]) end
for i = first, #ARGV, 2 do redis.call('hset', KEYS[1], 'r:' .. ARGV[i], ARGV[i + 1]) end
return 1
`

/** Fenced delete of every record; the token stays. KEYS[1] = session; ARGV[1] = token. */
export const SESSION_CLEAR_SCRIPT = `
if redis.call('hget', KEYS[1], 'token') ~= ARGV[1] then return 0 end
redis.call('del', KEYS[1])
redis.call('hset', KEYS[1], 'token', ARGV[1])
return 1
`

/** Migration: the whole hash as field, value, field, value… KEYS[1] = session. */
export const SESSION_DUMP_SCRIPT = `
return redis.call('hgetall', KEYS[1])
`

/**
 * Migration: replace a session with a dump. KEYS[1] = session; ARGV[1] = '1' to replace an
 * existing one; the rest is the dump. The token never goes backwards. Returns 1 when written.
 */
export const SESSION_RESTORE_SCRIPT = `
local token = tonumber(redis.call('hget', KEYS[1], 'token') or '0')
if ARGV[1] ~= '1' and redis.call('exists', KEYS[1]) == 1 then return 0 end
redis.call('del', KEYS[1])
for i = 2, #ARGV, 2 do redis.call('hset', KEYS[1], ARGV[i], ARGV[i + 1]) end
if token > tonumber(redis.call('hget', KEYS[1], 'token') or '0') then redis.call('hset', KEYS[1], 'token', token) end
return 1
`
