import type { MessageKey, Translate, Values } from "./index";

export type MessageParams = Values | ((t: Translate) => Values);
export interface LocalizedMessage {
  key: MessageKey;
  values?: MessageParams;
}

export function renderLocalized(t: Translate, { key, values }: LocalizedMessage): string {
  return t(key, typeof values === "function" ? values(t) : values);
}

/**
 * UI validators attach a translation key/parameters, but retain stable
 * diagnostic prose for tests and any non-UI callers. Translate at render time
 * so changing language also updates statuses already on screen.
 */
export class StudioInputError extends Error {
  constructor(message: string, readonly detail: LocalizedMessage) {
    super(message);
    this.name = "StudioInputError";
  }
}
