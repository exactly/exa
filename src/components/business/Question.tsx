import type React from "react";
import { useState } from "react";
import { Pressable } from "react-native";

import { AnimatePresence, XStack, YStack } from "tamagui";

import { Minus } from "../../generated/icons/Minus";
import { Plus } from "../../generated/icons/Plus";
import Text from "../shared/Text";

export default function Question({
  question,
  answer,
  children,
}: {
  answer: string;
  children?: React.ReactNode;
  question: string;
}) {
  const [open, setOpen] = useState(false);
  function toggle() {
    setOpen(!open);
  }
  return (
    <YStack gap="s4">
      <Pressable role="button" aria-expanded={open} onPress={toggle}>
        <XStack alignItems="center" gap="s4">
          <Text subHeadline primary flex={1}>
            {question}
          </Text>
          {open ? (
            <Minus size={20} color="interactiveBaseBrandDefault" />
          ) : (
            <Plus size={20} color="interactiveBaseBrandDefault" />
          )}
        </XStack>
      </Pressable>
      <AnimatePresence>
        {open && (
          <YStack
            key="answer"
            gap="s3_5"
            transition={{ preset: "quick", properties: "opacity, transform" }}
            opacity="1 enter:0"
            transform="translateY(0px) enter:translateY(-4px)"
          >
            <Pressable tabIndex={-1} onPress={toggle}>
              <Text footnote secondary>
                {answer}
              </Text>
            </Pressable>
            {children}
          </YStack>
        )}
      </AnimatePresence>
    </YStack>
  );
}
