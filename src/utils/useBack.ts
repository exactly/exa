import { useNavigation } from "expo-router";

export default function useBack() {
  const navigation = useNavigation();
  function back(fallback: () => void) {
    if (!navigation.isFocused()) return;
    if (navigation.canGoBack()) navigation.goBack();
    else fallback();
  }
  return back;
}
