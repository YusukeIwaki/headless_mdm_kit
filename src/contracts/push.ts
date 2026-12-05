// Frozen contract (ARCHITECTURE §7, §12).
export interface ApnsHeaders {
  topic?: string;
  pushType?: string;
  apnsId?: string;
  expiration?: string;
  priority?: string;
}

export interface PushReceipt {
  ok: boolean;
  status: number;
  apnsId: string;
  reason?: string;
  udid?: string;
}

export interface PushIngress {
  send(tokenHex: string, headers: ApnsHeaders, payload: { mdm?: unknown }): Promise<PushReceipt>;
}

export interface WakeEvent {
  topic: string;
  pushMagic: string;
  apnsId?: string;
  source: "apns" | "manual" | "poll";
}

export interface WakeBus {
  wake(deviceUdid: string, ev: WakeEvent): void;
}
