import React from "react";
import { Platform } from "react-native";

import { Toast } from "@tamagui/toast";
import { getTokens, XStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";

import Text from "./Text";
import View from "./View";
import { Info as InfoIcon } from "../../generated/icons/Info";
import useInsets from "../../utils/useInsets";

export default function NotificationToast() {
  const { left, top, right } = useInsets();
  const { data: banner = 0 } = useQuery<number>({ queryKey: ["banner"] });
  return (
    <Toast native={Platform.OS !== "web"} position="top-center" burntOptions={{ from: banner ? "bottom" : "top" }}>
      <Toast.Viewport offset={{ top: (top || getTokens().space.s4.val) + banner, left, right }}>
        <Toast.List
          renderItem={({ toast, index }) => {
            const type = toast.type === "error" || toast.type === "success" ? toast.type : "info";
            return (
              <Toast.Item
                toast={toast}
                index={index}
                backgroundColor="backgroundSoft"
                borderColor={
                  { success: "borderSuccessSoft", error: "borderErrorSoft", info: "borderInformationSoft" }[type]
                }
                borderWidth={1}
                borderRadius="r3"
                marginHorizontal="auto"
              >
                <XStack
                  justifyContent="space-between"
                  alignItems="center"
                  backgroundColor="transparent"
                  alignSelf="center"
                  maxWidth="100%"
                >
                  <View
                    padding="s4"
                    justifyContent="center"
                    alignItems="center"
                    backgroundColor={
                      {
                        success: "interactiveBaseSuccessSoftDefault",
                        error: "interactiveBaseErrorSoftDefault",
                        info: "interactiveBaseInformationSoftDefault",
                      }[type]
                    }
                    borderTopLeftRadius="r3"
                    borderBottomLeftRadius="r3"
                  >
                    <InfoIcon
                      size={24}
                      color={
                        { success: "uiSuccessSecondary", error: "uiErrorSecondary", info: "uiInfoSecondary" }[type]
                      }
                    />
                  </View>
                  <View padding="s4" flexShrink={1}>
                    <Toast.Title>
                      <Text
                        footnote
                        color={{ success: "uiSuccessPrimary", error: "uiErrorPrimary", info: "uiInfoPrimary" }[type]}
                      >
                        {typeof toast.title === "function" ? toast.title() : toast.title}
                      </Text>
                    </Toast.Title>
                  </View>
                </XStack>
              </Toast.Item>
            );
          }}
        />
      </Toast.Viewport>
    </Toast>
  );
}
