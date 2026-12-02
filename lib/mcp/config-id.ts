export const CONFIG_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export function isValidConfigId(configId: string): boolean {
  return CONFIG_ID_PATTERN.test(configId);
}

export function assertValidConfigId(configId: string): void {
  if (!isValidConfigId(configId)) {
    throw new Error('Invalid configuration ID');
  }
}

export function invalidConfigIdResponse(): Response {
  return Response.json({ detail: 'Invalid configuration ID' }, { status: 400 });
}
