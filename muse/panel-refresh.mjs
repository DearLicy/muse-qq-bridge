#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const panelRefreshSpec = JSON.parse(
  readFileSync(join(here, 'panel-refresh.json'), 'utf8'),
);

export function validatePanelRefreshSpec(spec = panelRefreshSpec) {
  const errors = [];
  const schedule = spec?.schedule;
  if (spec?.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (spec?.creator !== 'muse-agent') errors.push('creator must be muse-agent');
  if (spec?.creationTool !== 'cron.add_artifact_action') {
    errors.push('creationTool must be cron.add_artifact_action');
  }
  if (spec?.idempotency?.stableJobId !== 'qq-bot-panel-refresh') {
    errors.push('stableJobId must be qq-bot-panel-refresh');
  }
  if (spec?.idempotency?.neverCreateDuplicate !== true) {
    errors.push('neverCreateDuplicate must be true');
  }
  if (schedule?.id !== 'qq-bot-panel-refresh') errors.push('schedule.id mismatch');
  if (schedule?.owner !== 'space:qq-bot-kong-jian-mian-ban') {
    errors.push('schedule.owner mismatch');
  }
  if (schedule?.enabled !== true) errors.push('schedule must be enabled');
  if (schedule?.execution?.kind !== 'space_action') {
    errors.push('execution.kind must be space_action');
  }
  if (schedule?.execution?.slug !== 'qq-bot-kong-jian-mian-ban') {
    errors.push('execution.slug mismatch');
  }
  if (schedule?.execution?.action !== 'refreshSnapshot') {
    errors.push('execution.action must be refreshSnapshot');
  }
  if (schedule?.execution?.args?.force !== false) {
    errors.push('execution.args.force must be false');
  }
  if (schedule?.schedule?.kind !== 'interval' || schedule?.schedule?.every !== '1m') {
    errors.push('schedule must run every 1m');
  }
  if (schedule?.delivery !== 'silent') errors.push('delivery must be silent');
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = validatePanelRefreshSpec();
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else if (process.argv.includes('--check')) {
    console.log('panel-refresh spec ok: qq-bot-panel-refresh interval@1m');
  } else {
    console.log(JSON.stringify(panelRefreshSpec, null, 2));
  }
}
