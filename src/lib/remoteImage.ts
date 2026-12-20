/** Host of an http(s) or protocol-relative image URL, or null for data:, asset:, local and relative sources. */
export function remoteImageHost(src: string | undefined): string | null {
  if (!src || !/^(https?:)?\/\//i.test(src)) return null;
  try {
    const { host, hostname } = new URL(src, "https://placeholder.invalid");
    return hostname === "asset.localhost" ? null : host;
  } catch {
    return null;
  }
}
