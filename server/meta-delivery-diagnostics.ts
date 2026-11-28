// Log only Meta's error explanation, never the webhook, recipient or credentials.
function diagnosticText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/(?:access_token|api_token|token|secret|password)\s*[=:]\s*["']?[^\s,"'}]+/gi, '[credential redacted]')
    .replace(/\b(?:EAA|sk-)[A-Za-z0-9_-]+\b/g, '[credential redacted]')
    .replace(/\+?\d[\d ()-]{6,}\d/g, '[number redacted]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .slice(0, 1000);
}

export function metaDeliveryDiagnostics(errors: unknown) {
  if (!Array.isArray(errors)) return [];
  return errors.slice(0, 3).map(error => ({
    code: Number.isSafeInteger(error?.code) ? error.code : null,
    title: diagnosticText(error?.title),
    message: diagnosticText(error?.message),
    details: diagnosticText(error?.error_data?.details),
  }));
}
