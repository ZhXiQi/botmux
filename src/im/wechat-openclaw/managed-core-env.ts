import { resolve } from 'node:path';
import { CORE_ONLY_FROZEN_LOOPBACK_ENV, MANAGED_CORE_NO_CLAIM_ENV, redactChildEnv, scrubClaudeSessionMarkerEnv, scrubSessionCliHomeEnv, scrubSessionTurnMarkerEnv, scrubWorkflowWorkerEnv } from '../../utils/child-env.js';
import { CORE_ONLY_BOT_PROFILE_ENV, NATIVE_GATEWAY_CORE_ENV, NATIVE_GATEWAY_CUSTOMIZATION_DIR_ENV } from '../../core/runtime-mode.js';
import { NATIVE_GATEWAY_CORE_CREDENTIAL_ENV } from '../../core/native-gateway-credential.js';
import { validateCoreOnlyBotProfile } from '../../core/core-only-bot-profile.js';
import { wecomCustomizationStoreDir } from '../../services/customization-scope.js';
import type { WechatOpenclawConfig } from './config.js';

export function wechatOpenclawManagedCoreEnvironment(config: Pick<WechatOpenclawConfig, 'managedCore'>, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const core = config.managedCore;
  const profile = validateCoreOnlyBotProfile(core.botConfig ?? {});
  const env = redactChildEnv(baseEnv) as NodeJS.ProcessEnv;
  scrubSessionTurnMarkerEnv(env); scrubSessionCliHomeEnv(env); scrubClaudeSessionMarkerEnv(env); scrubWorkflowWorkerEnv(env);
  env.BOTMUX_CORE_ONLY = '1';
  env[NATIVE_GATEWAY_CORE_ENV] = '1';
  env[NATIVE_GATEWAY_CUSTOMIZATION_DIR_ENV] = wecomCustomizationStoreDir(baseEnv);
  env.BOTMUX_CORE_BOT_CONFIG = JSON.stringify(profile);
  env.BOTMUX_CORE_CLI = core.cli;
  env.BOTMUX_CORE_BACKEND = core.backend;
  env.BOTMUX_CORE_WORKING_DIR = resolve(core.workingDirectory);
  if (core.model) env.BOTMUX_CORE_MODEL = core.model;
  else delete env.BOTMUX_CORE_MODEL;
  env.BOTMUX_API_PORT = String(core.port);
  env.BOTMUX_API_ONLY_BOT = core.botId;
  env.BOTMUX_CORE_STATE_DIR = resolve(core.stateDir);
  env.SESSION_DATA_DIR = resolve(core.stateDir);
  env.BOTMUX_DATA_DIR = resolve(core.stateDir);
  env.BOTMUX_DAEMON_INDEX = '-1';
  env.BOTMUX_DAEMON_NAME = core.botId;
  env.LARK_APP_ID = core.botId;
  env.LARK_APP_SECRET = '';
  env.BOTMUX_API_ONLY = '1';
  env.BOTMUX_CORE_SKIP_DOTENV = '1';
  env[CORE_ONLY_BOT_PROFILE_ENV] = JSON.stringify(profile);
  Object.assign(env, CORE_ONLY_FROZEN_LOOPBACK_ENV, MANAGED_CORE_NO_CLAIM_ENV);
  delete env[NATIVE_GATEWAY_CORE_CREDENTIAL_ENV];
  return env;
}
