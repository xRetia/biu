// SPDX-License-Identifier: AGPL-3.0-only
import type { SyncRoom } from "./room";

export interface Env {
  ROOMS: DurableObjectNamespace<SyncRoom>;
}
