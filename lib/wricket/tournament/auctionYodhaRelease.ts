/**
 * Build switch for the AuctionYodha import screens. Off unless the build sets
 * EXPO_PUBLIC_ENABLE_AUCTION_YODHA_IMPORT=true. The server flag
 * `auction_yodha_import` must also be on: this only lets one web build (the
 * test link) show the screens while another (the live site) hides them.
 * The default must spell out `process.env.EXPO_PUBLIC_…` literally: Expo only
 * inlines literal references into app bundles.
 */
export function isAuctionYodhaImportBuildEnabled(
  env: Record<string, string | undefined> = { EXPO_PUBLIC_ENABLE_AUCTION_YODHA_IMPORT: process.env.EXPO_PUBLIC_ENABLE_AUCTION_YODHA_IMPORT },
): boolean {
  return env.EXPO_PUBLIC_ENABLE_AUCTION_YODHA_IMPORT === 'true';
}
