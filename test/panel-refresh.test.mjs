import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  panelRefreshSpec,
  validatePanelRefreshSpec,
} from '../muse/panel-refresh.mjs';

test('panel refresh spec tells Muse to create one silent 1m space-action cron', () => {
  assert.deepEqual(validatePanelRefreshSpec(), []);
  assert.equal(panelRefreshSpec.creator, 'muse-agent');
  assert.equal(panelRefreshSpec.creationTool, 'cron.add_artifact_action');
  assert.equal(panelRefreshSpec.idempotency.beforeCreate, 'cron.list');
  assert.equal(panelRefreshSpec.idempotency.ifExists, 'reuse-and-verify');
  assert.equal(panelRefreshSpec.schedule.schedule.every, '1m');
  assert.equal(panelRefreshSpec.schedule.execution.action, 'refreshSnapshot');
  assert.equal(panelRefreshSpec.schedule.delivery, 'silent');
});

test('panel refresh CLI validates and prints the machine-readable spec', () => {
  const check = execFileSync(
    process.execPath,
    ['muse/panel-refresh.mjs', '--check'],
    { encoding: 'utf8' },
  );
  assert.match(check, /qq-bot-panel-refresh interval@1m/);

  const printed = JSON.parse(execFileSync(
    process.execPath,
    ['muse/panel-refresh.mjs'],
    { encoding: 'utf8' },
  ));
  assert.equal(printed.schedule.id, 'qq-bot-panel-refresh');
  assert.equal(printed.schedule.owner, 'space:qq-bot-kong-jian-mian-ban');
});
