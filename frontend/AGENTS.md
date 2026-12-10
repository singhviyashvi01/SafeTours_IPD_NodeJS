# Expo SDK 58

This app uses **Expo SDK 58** (`expo ~58.x`, React Native 0.88). Use the docs for THAT version:

https://docs.expo.dev/versions/v58.0.0/

- Install native modules with `npx expo install <package>` so versions match SDK 58.
- `expo-notifications` remote push and `expo-task-manager` / background location do not work in Expo Go: use an EAS development build.
- The `TextDecoder` Expo installs is UTF-8 only, and h3-js needs `utf-16le` as soon as it loads. `src/polyfills/textDecoder.js` adds it and must stay the first local import in `index.js`.
- Notification handler fields in SDK 54: `shouldShowBanner`, `shouldShowList` (not `shouldShowAlert`).
