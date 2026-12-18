import allowedImageHosts from "@/config/imageHosts.json";

export function getAllowedImageHosts(): readonly string[] {
  return allowedImageHosts;
}

export function isAllowedImageUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return false;
  }

  if (trimmed.startsWith("/")) {
    return true;
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }

  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    return false;
  }

  return allowedImageHosts.includes(url.hostname.toLowerCase());
}
