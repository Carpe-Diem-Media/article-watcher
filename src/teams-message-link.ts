const teamsOrigins = new Set(['https://teams.microsoft.com', 'https://teams.cloud.microsoft']);

export function isApprovedTeamsMessageLink(
  link: string, destination: { teamId: string; channelId: string; tenantId: string },
): boolean {
  // Check the raw path before URL parsing can normalize away extra segments.
  const parts = /^[A-Za-z]+:\/\/[A-Za-z.]+(?::443)?\/l\/message\/([^/?#]+)\/[0-9]+(\?[^#]*)$/u.exec(link);
  if (!parts || /[\\\p{White_Space}\p{Cc}]/u.test(link)) return false;

  try {
    const url = new URL(link);
    if (!teamsOrigins.has(url.origin)) return false;
    const channel = decodeURIComponent(parts[1]);
    if (channel !== destination.channelId || /[\\/]/.test(channel)) return false;

    // URLSearchParams is forgiving about malformed escapes in query values.
    decodeURIComponent(parts[2]);
    const groups = url.searchParams.getAll('groupId');
    const tenants = url.searchParams.getAll('tenantId');
    return groups.length === 1 && groups[0] === destination.teamId &&
      (tenants.length === 0 || tenants.length === 1 && tenants[0] === destination.tenantId);
  } catch {
    return false;
  }
}
