// Frozen contract (ARCHITECTURE §5, §12). Plist-shaped messages are plain objects;
// Buffer values encode plist <data>, Date encodes <date>.
export type PlistDict = Record<string, unknown>;

export interface ErrorChainItem {
  ErrorCode: number;
  ErrorDomain: string;
  LocalizedDescription: string;
  USEnglishDescription: string;
}

export type ConnectStatus = "Idle" | "Acknowledged" | "Error" | "CommandFormatError" | "NotNow";

export interface ConnectReport extends PlistDict {
  UDID?: string;
  EnrollmentID?: string;
  Status: ConnectStatus;
  CommandUUID?: string;
  ErrorChain?: ErrorChainItem[];
}

export interface MdmCommand {
  CommandUUID: string;
  Command: PlistDict & { RequestType: string };
}

export type CheckInMessageType =
  | "Authenticate" | "TokenUpdate" | "CheckOut" | "DeclarativeManagement"
  | "GetBootstrapToken" | "SetBootstrapToken" | "GetToken" | "ReturnToService" | "UserAuthenticate";

export interface CheckInMessage extends PlistDict {
  MessageType: CheckInMessageType;
  Topic?: string;
  UDID?: string;
  EnrollmentID?: string;
}

export interface CheckInResponse {
  status: number;
  /** parsed plist dict when server returned one */
  plist?: PlistDict;
  /** raw JSON (DDM endpoints return raw JSON, not plist) */
  json?: unknown;
  text: string;
}

export function errorChain(code: number, domain: string, description: string): ErrorChainItem[] {
  return [{ ErrorCode: code, ErrorDomain: domain, LocalizedDescription: description, USEnglishDescription: description }];
}
