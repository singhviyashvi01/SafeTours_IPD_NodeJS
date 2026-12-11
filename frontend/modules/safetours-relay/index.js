import { requireOptionalNativeModule } from 'expo-modules-core';

/**
 * JS side of the local Android module (modules/safetours-relay). On iOS, in Expo Go, on the web and in a build made
 * before this module existed, `SafeToursRelay` is null: the Bluetooth relay is simply not offered.
 */
export const SafeToursRelay = requireOptionalNativeModule('SafeToursRelay');
