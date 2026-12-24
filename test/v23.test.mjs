import test from 'node:test'; import assert from 'node:assert/strict';
import { classifyNoMention } from '../src/group.mjs';
test('classifyNoMention sub-classes (v2.2.2)', () => {
  assert.equal(classifyNoMention({ content: '大家好' }), 'no-mention:plain');
  assert.equal(classifyNoMention({}), 'no-mention:plain');
  assert.equal(classifyNoMention(null), 'no-mention:plain');
  assert.equal(classifyNoMention({ mentions: [{ id: 'other' }], content: 'hi' }),
    'no-mention:mentions-other');
  assert.equal(classifyNoMention({ mentions: [{ id: 'x', bot: true }], content: 'hi' }),
    'no-mention:mentions-bot');
  // is_you bot is a real @bot, never classified here; bot flag wins over inline
  assert.equal(classifyNoMention({ mentions: [{ bot: true }], content: '<@other> hi' }),
    'no-mention:mentions-bot');
  assert.equal(classifyNoMention({ content: '<@other> hi' }), 'no-mention:inline-at-other');
  assert.equal(classifyNoMention({ content: '<@!other> hi' }), 'no-mention:inline-at-other');
  assert.equal(classifyNoMention({ mentions: [], content: 'a < b' }), 'no-mention:plain');
});
