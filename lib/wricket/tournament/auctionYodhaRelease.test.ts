import { describe, expect, it } from 'vitest';
import { isAuctionYodhaImportBuildEnabled } from './auctionYodhaRelease';

describe('AuctionYodha import build switch', () => {
  it('is off unless the build sets it to exactly true', () => {
    expect(isAuctionYodhaImportBuildEnabled({})).toBe(false);
    expect(isAuctionYodhaImportBuildEnabled({ EXPO_PUBLIC_ENABLE_AUCTION_YODHA_IMPORT: 'false' })).toBe(false);
    expect(isAuctionYodhaImportBuildEnabled({ EXPO_PUBLIC_ENABLE_AUCTION_YODHA_IMPORT: '1' })).toBe(false);
    expect(isAuctionYodhaImportBuildEnabled({ EXPO_PUBLIC_ENABLE_AUCTION_YODHA_IMPORT: 'true' })).toBe(true);
  });
});
