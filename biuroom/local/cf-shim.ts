// SPDX-License-Identifier: AGPL-3.0-only
export class DurableObject<Env = unknown> {
  ctx: any;
  env: Env;

  constructor(ctx: any, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
