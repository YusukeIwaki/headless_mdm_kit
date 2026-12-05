// Frozen contract (ARCHITECTURE §8, §12). Shapes per apple/device-management
// declarative/protocol/*.yaml (see docs/ARCHITECTURE.md §15 sources).
export type DeclarationCategory = "Activations" | "Configurations" | "Assets" | "Management";
export const CATEGORY_PATH: Record<DeclarationCategory, string> = {
  Activations: "activation", Configurations: "configuration", Assets: "asset", Management: "management",
};

export interface Declaration {
  Type: string;
  Identifier: string;
  ServerToken: string;
  Payload: Record<string, unknown>;
}

export interface TokensResponse {
  SyncTokens: { DeclarationsToken: string; Timestamp: string };
}

export interface DeclarationItemsResponse {
  Declarations: Record<DeclarationCategory, Array<{ Identifier: string; ServerToken: string }>>;
  DeclarationsToken: string;
}

export interface DeclarationReason { code: string; description?: string; details?: string }

export interface StoredDeclaration {
  category: DeclarationCategory;
  declaration: Declaration;
  active: boolean;
  valid: "valid" | "invalid" | "unknown";
  reasons: DeclarationReason[];
}

export interface DdmDeviceState {
  declarationsToken?: string;
  declarations: Record<string, StoredDeclaration>; // by Identifier
  /** effective (applied) configuration payloads by declaration Identifier */
  effective: Record<string, Record<string, unknown>>;
  subscriptions: string[];
  lastStatusSent?: Record<string, unknown>;
  lastFullReportAt?: string;
}

export function emptyDdmState(): DdmDeviceState {
  return { declarations: {}, effective: {}, subscriptions: [] };
}

export interface StatusReport {
  StatusItems: Record<string, unknown>;
  Errors: Array<{ StatusItem: string; Reasons?: DeclarationReason[] }>;
  FullReport?: boolean;
}

export type DdmEndpoint = "tokens" | "declaration-items" | "status" | `declaration/${string}/${string}`;
