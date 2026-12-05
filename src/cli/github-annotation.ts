export function escapeAnnotationData(value: string): string {
  return value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

export function escapeAnnotationProperty(value: string): string {
  return escapeAnnotationData(value).replaceAll(":", "%3A").replaceAll(",", "%2C");
}
