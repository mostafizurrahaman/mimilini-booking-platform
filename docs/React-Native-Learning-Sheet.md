# React Native Learning Sheet

A study plan and quick reference for a developer who already knows TypeScript and Node, and wants to learn React Native properly. The practice project is a customer app for this booking platform.

**How to use it**

1. Go through the levels in order. Do not skip the **Build** tasks.
2. Tick a box only when you can do it **without copying**.
3. A level is finished when you can answer its **Check yourself** questions out loud.

**Pace:** about 8 weeks at 1–2 hours a day. Level 0 can be shorter if React is already comfortable.

---

## The mental model

| On the web | In React Native |
| --- | --- |
| `div` | `View` |
| `p`, `span` | `Text` (all text **must** be inside it) |
| `img` | `Image` (or `expo-image`) |
| `input` | `TextInput` |
| `button` | `Pressable` |
| scrolling page | `ScrollView` / `FlatList` (nothing scrolls by itself) |
| CSS files | `StyleSheet` objects, no cascade |
| `display: block` | everything is flexbox, `flexDirection: 'column'` by default |
| URL router | navigation stack and tabs (Expo Router) |
| `localStorage` | `AsyncStorage`; `expo-secure-store` for secrets |

Your JavaScript does not render HTML. It describes a UI, and React Native draws it with **real native views**.

---

## Setup (day 1)

You need Node LTS and a phone or an emulator.

```bash
npx create-expo-app@latest rn-practice
cd rn-practice
npx expo start
```

- Create it **outside this repo**. Moving it into `apps/` can come later, after you understand how Metro works in a pnpm monorepo.
- Use **Expo**. The official React Native docs recommend starting with a framework.
- **Expo Go** is fine for Levels 0–4. Native libraries that Expo Go does not include (Stripe, Firebase push) need a **development build**.
- On Windows you can run Android locally. iOS needs a real iPhone plus EAS Build (with a paid Apple developer account), or a Mac.

---

## Level 0: React and TypeScript basics (week 1)

- [ ] Components, props, `children`
- [ ] `useState`, and why state must not be mutated
- [ ] `useEffect`: dependencies and cleanup
- [ ] `useRef`, `useMemo`, `useCallback`: what each one is for
- [ ] Rendering lists and why `key` matters
- [ ] Lifting state up, `useContext`
- [ ] Writing a custom hook
- [ ] Typing props, state and events in TypeScript

**Build:** a todo list with add, toggle, delete and filter.

**Check yourself**
- What makes a component re-render?
- When do you *not* need `useEffect`?

---

## Level 1: Core components and layout (week 2)

- [ ] `View`, `Text`, `Image`, `TextInput`, `Pressable`, `ScrollView`
- [ ] `StyleSheet.create`, style arrays, conditional styles
- [ ] Flexbox: `flex`, `flexDirection`, `justifyContent`, `alignItems`, `gap`
- [ ] Absolute positioning
- [ ] `useWindowDimensions` for different screen sizes
- [ ] Safe areas with `react-native-safe-area-context`
- [ ] Platform differences: `Platform.OS`, `Platform.select`, shadows
- [ ] Keyboard handling: `KeyboardAvoidingView`

```tsx
import { Pressable, StyleSheet, Text, View } from 'react-native'

type Props = { name: string; price: number; onBook: () => void }

export function ServiceCard({ name, price, onBook }: Props) {
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{name}</Text>
      <Text>${price}</Text>
      <Pressable
        onPress={onBook}
        style={({ pressed }) => [styles.button, pressed && styles.pressed]}
      >
        <Text style={styles.buttonText}>Book</Text>
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  card: { padding: 16, gap: 8, borderRadius: 12, backgroundColor: '#fff' },
  title: { fontSize: 18, fontWeight: '600' },
  button: { padding: 12, borderRadius: 8, backgroundColor: '#111', alignItems: 'center' },
  pressed: { opacity: 0.7 },
  buttonText: { color: '#fff' },
})
```

**Build:** a login screen and an artist profile screen with fake data.

**Check yourself**
- Why is `alignItems` horizontal in a column but vertical in a row?
- What happens to text placed directly inside a `View`?

---

## Level 2: Lists and navigation (week 3)

- [ ] `FlatList`: `data`, `renderItem`, `keyExtractor`
- [ ] Empty state, pull to refresh, infinite scroll (`onEndReached`)
- [ ] `SectionList`
- [ ] Expo Router: file-based routes and `_layout.tsx`
- [ ] Stack and tab navigators
- [ ] Route params (`useLocalSearchParams`) and typed routes
- [ ] Modals
- [ ] Protected routes (logged in vs logged out)
- [ ] Deep links

```text
app/
  _layout.tsx          root: providers, auth guard
  (auth)/login.tsx
  (tabs)/_layout.tsx   bottom tabs
  (tabs)/index.tsx     home: artists
  (tabs)/bookings.tsx
  artist/[id].tsx      artist details
```

**Build:** tabs, an artist list, and tap to open artist details.

**Check yourself**
- Why is a `ScrollView` with `.map()` bad for 500 items?
- What is the difference between `router.push` and `router.replace`?

---

## Level 3: Data, forms and auth (weeks 4–5)

- [ ] `fetch`, loading / error / empty states
- [ ] TanStack Query: queries, mutations, cache invalidation, pagination
- [ ] Forms with `react-hook-form` and `zod` (this repo already uses Zod)
- [ ] Global state: Context first, then Zustand if you need it
- [ ] Token storage with `expo-secure-store`
- [ ] Access token expiry: refresh once, retry, else log out
- [ ] Environment variables (`EXPO_PUBLIC_*` values are visible to users, never put secrets there)
- [ ] Image picking and multipart upload

```ts
// The phone cannot reach "localhost" on your PC.
// Real phone: your PC's LAN IP. Android emulator: http://10.0.2.2:8080
const BASE_URL = process.env.EXPO_PUBLIC_API_URL // e.g. http://192.168.0.10:8080/api/v1

export async function api<T>(path: string, token?: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  })
  const body = await res.json()
  if (!res.ok) throw new Error(body.message ?? 'Request failed')
  return body.data as T
}
```

**Build:** real login, real artist list and "My bookings" from this server (see the endpoint table below).

**Check yourself**
- Why not keep a refresh token in `AsyncStorage`?
- After creating a booking, how does the bookings list update?

---

## Level 4: Device features and real time (week 6)

- [ ] Permissions: ask at the moment of use, handle "denied"
- [ ] Camera and image picker
- [ ] Location and maps
- [ ] `AppState` (foreground / background)
- [ ] Network status and offline handling
- [ ] Socket.IO client: connect, join rooms, clean up listeners
- [ ] Development builds
- [ ] Push notifications: permission, token, tap to open a screen

```ts
import { io } from 'socket.io-client'

const socket = io(SERVER_URL, { auth: { token: accessToken } }) // server URL without /api/v1

socket.emit('chat:join', { chatId })
socket.on('chat:new_message', (message) => {
  // update the message list
})

// in the useEffect cleanup:
// socket.off('chat:new_message'); socket.disconnect()
```

This server sends push with **Firebase (FCM)**, so the app must send an **FCM token** as `fcmToken`. An Expo push token will not work with it. Use `@react-native-firebase/messaging`, or the native device token from `expo-notifications` on Android.

**Build:** a chat screen and push notification handling.

---

## Level 5: Payments, animation and performance (week 7)

- [ ] `@stripe/stripe-react-native` with test cards (development build)
- [ ] Never decide the price or payment success on the phone; the server and webhooks do
- [ ] `react-native-reanimated` and `react-native-gesture-handler`
- [ ] React DevTools Profiler: find unnecessary re-renders
- [ ] Tune `FlatList`, or try `FlashList`
- [ ] Use `expo-image` for caching
- [ ] Accessibility: `accessibilityLabel`, `accessibilityRole`, font scaling
- [ ] Know the basics of the New Architecture (JSI, Fabric, TurboModules)

**Build:** a booking checkout flow with a test payment.

**Check yourself**
- What is the difference between the JS thread and the UI thread?
- Why can an animation stutter while data is being processed?

---

## Level 6: Ship it (week 8)

- [ ] Tests with Jest and React Native Testing Library
- [ ] One end-to-end flow with Maestro
- [ ] Error reporting (for example Sentry)
- [ ] App icon, splash screen, app config, bundle identifiers
- [ ] EAS Build and EAS Submit
- [ ] EAS Update: what can be updated over the air (JS and assets) and what needs a new store build (native code)
- [ ] Store requirements: privacy policy, account deletion, permission descriptions

**Build:** a release build installed on a real phone.

---

## Practice project: endpoints from this server

Base path: `/api/v1`. Check each route's validation file for the exact request body and query.

| Screen | Endpoint | Level |
| --- | --- | --- |
| Sign up and OTP | `POST /auth/sign-up`, `POST /auth/verify-signup-otp` | 3 |
| Login | `POST /auth/login` (returns `accessToken`, `refreshToken`) | 3 |
| Refresh session | `POST /auth/refresh-token` with `{ refreshToken }` in the body | 3 |
| Current user | `GET /auth/me` | 3 |
| Categories | `GET /category/all` | 3 |
| Artist list and details | `GET /artist/all`, `GET /artist/:artistId` | 2–3 |
| My bookings | `GET /bookings/my-bookings` | 3 |
| Price preview | `POST /bookings/preview` | 5 |
| Create booking | `POST /bookings` | 5 |
| Logout | `POST /auth/logout` with `{ fcmToken, refreshToken }` | 4 |

---

## Common mistakes

| Mistake | Fix |
| --- | --- |
| "Text strings must be rendered within a `<Text>` component" | Wrap the text. Watch for `{count && <X />}` when `count` is `0` |
| Network request failed | Do not use `localhost`; use the LAN IP and the same Wi-Fi |
| List does not scroll | Give the parent `flex: 1` |
| `FlatList` inside `ScrollView` | Use `ListHeaderComponent` and `ListFooterComponent` |
| Screen does not reload when you go back | The screen stayed mounted; use `useFocusEffect` or query invalidation |
| Keyboard covers the input | `KeyboardAvoidingView` or a keyboard library |
| Works on iOS, broken on Android (or the reverse) | Test both early |
| Library crashes in Expo Go | It needs a development build |

---

## Commands

```bash
npx expo start              # start the dev server
npx expo start -c           # start with a cleared cache
npx expo install <package>  # install a version that matches your Expo SDK
npx expo-doctor             # check the project for problems
npx expo run:android        # local development build (needs Android Studio)
npx eas-cli@latest build    # cloud build
```

---

## Where to learn

- React: https://react.dev/learn
- React Native: https://reactnative.dev/docs/getting-started
- Expo: https://docs.expo.dev
- Expo Router: https://docs.expo.dev/router/introduction/
- TanStack Query: https://tanstack.com/query/latest

Library advice changes quickly. When this sheet and the official docs disagree, follow the docs.

---

## Progress log

| Week | Level | What I built | What is still unclear |
| --- | --- | --- | --- |
| 1 | 0 | | |
| 2 | 1 | | |
| 3 | 2 | | |
| 4 | 3 | | |
| 5 | 3 | | |
| 6 | 4 | | |
| 7 | 5 | | |
| 8 | 6 | | |
