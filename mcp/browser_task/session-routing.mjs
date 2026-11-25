export function selectSession(startUrl, session, name, providers) {
  providers = providers.filter(provider => provider.enabled !== false);
  const origin = new URL(startUrl).origin;
  if (session === 'isolated') return null;
  const registered = providers.filter(provider => name ? provider.name === name : provider.origins.includes(origin));
  const candidates = !registered.length && !name ? providers.filter(provider => provider.default === true) : registered;
  if (candidates.length > 1) throw new Error('More than one browser provider matches this site. Specify provider.');
  if (candidates.length === 1) return { ...candidates[0], origins: [...new Set([origin, ...candidates[0].origins])] };
  if (session === 'existing' || name) throw new Error('No registered browser provider matches this site.');
  return null;
}

export function assertAllowedPage(url, origins) {
  if (!origins.includes(new URL(url).origin)) throw new Error('Browser went outside the site registered for this session.');
}
