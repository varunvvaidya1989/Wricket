import { Tabs } from 'expo-router';
import React from 'react';
import { colors } from '@/lib/wricket/presentation/design';
import { View } from 'react-native';
import { WricketRootHeader } from '@/components/wricket/navigation/WricketRootHeader';

export default function TabLayout() {
  return (
    <View style={{ flex: 1 }}>
    <WricketRootHeader />
    <Tabs
      tabBar={() => null}
      screenOptions={{
        sceneStyle: {
          backgroundColor: colors.bg,
        },
        headerShown: false,
        tabBarHideOnKeyboard: true,
      }}
    >
      {/* Navigation is the section row in WricketRootHeader; keep titles in step with it. */}
      <Tabs.Screen name="live" options={{ title: 'Now' }} />
      <Tabs.Screen name="my-wricket" options={{ title: 'My game' }} />
      <Tabs.Screen name="tournaments" options={{ title: 'Tournaments' }} />
      <Tabs.Screen name="search" options={{ title: 'Explore' }} />
      <Tabs.Screen name="stats" options={{ title: 'Performance' }} />
      <Tabs.Screen name="me" options={{ title: 'Cricket profile' }} />
      {/* /wricket only redirects to Now. */}
      <Tabs.Screen name="index" options={{ href: null }} />
    </Tabs>
    </View>
  );
}
