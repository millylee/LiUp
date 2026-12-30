/** Implement on the instance of the default-exported class (api: "node-provider-v2"). */
export interface SoftwareProvider {
  getAvailability(): Availability | Promise<Availability>;
  listInstalledSoftware(): Installation[] | Promise<Installation[]>;
  checkForUpdates?(items: Installation[]): Outcome[] | Promise<Outcome[]>;
  updateSoftware?(request: UpdateRequest): UpdateResult | Promise<UpdateResult>;
}

export interface Availability {
  available: boolean;
  detail: string;
  /** Set false when the installed tool only supports listing on this machine. */
  canCheckForUpdates?: boolean;
}

/** Original source-level interface for api: "node-provider-v1". */
export interface Provider {
  probe(): Probe | Promise<Probe>;
  inventory(): Installation[] | Promise<Installation[]>;
  check(items: Installation[]): Outcome[] | Promise<Outcome[]>;
}

export interface Probe {
  available: boolean;
  detail: string;
  can_check?: boolean;
}

export interface Installation {
  id: string;
  name: string;
  installed: string;
  scope: string;
}

export type UpdateMode = 'exact' | 'latest';
export type UpdateAction = { mode: UpdateMode } | { reason: string };
export interface UpdateRequest {
  item: Installation;
  expectedCandidate: string;
  mode: UpdateMode;
}
export interface UpdateResult {
  status: 'completed' | 'already_current' | 'stale' | 'failed' | 'unverified' | 'restart_required';
  detail?: string;
}
export type Outcome =
  | { id: string; status: 'update_available'; candidate: string; detail?: string; updateAction?: UpdateAction }
  | { id: string; status: 'current' | 'not_reported' | 'unknown'; candidate?: string; detail?: string; updateAction?: { reason: string } };
