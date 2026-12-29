import { test } from 'node:test'
import assert from 'node:assert/strict'
import { error } from '../src/http.js'
import { changeTag } from '../src/scenes/bindings.js'

test('both scene tag operations retain the missing parameter message and validate IDs', async () => {
  for (const adding of [false, true]) {
    const ctx = { params:{ id:7 }, query:{}, error }
    await assert.rejects(changeTag(ctx, adding), { status:400, message:'缺少参数：tags_id' })
    ctx.query.tags_id = -1
    await assert.rejects(changeTag(ctx, adding), { status:400, message:/positive integer/ })
  }
})
