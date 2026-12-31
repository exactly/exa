import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";

import { XStack, YStack } from "tamagui";

import { Field, TextField } from "./recipientForm";
import { Check } from "../../generated/icons/Check";
import { Contact } from "../../generated/icons/Contact";
import usePickContact from "../../utils/usePickContact";
import Blocky from "../shared/Blocky";
import ModalSheet from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function ContactSheet({
  contact,
  onClose,
  onDelete,
}: {
  contact?: { address: string; ens: string; name?: string };
  onClose: (name?: string) => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState<string>();
  const { mutate: pick, isPending: picking } = usePickContact(({ fullName }) => {
    if (contact && fullName) setName(fullName);
  });
  function close(updated?: string) {
    onClose(updated);
    setName(undefined);
  }
  return (
    <ModalSheet
      open={!!contact}
      onClose={() => {
        close();
      }}
    >
      <SafeView backgroundColor="backgroundSoft" paddingHorizontal="s5" paddingTop="s7">
        <YStack gap="s5">
          <Text emphasized headline primary>
            {t("Edit contact")}
          </Text>
          {contact && (
            <XStack gap="s3" alignItems="center">
              <View borderRadius="r_0" overflow="hidden">
                <Blocky seed={contact.address} />
              </View>
              <YStack gap="s2" flex={1}>
                {!!contact.ens && (
                  <Text title3 primary>
                    {contact.ens}
                  </Text>
                )}
                <Text footnote secondary mono>
                  {contact.address}
                </Text>
              </YStack>
            </XStack>
          )}
          <YStack gap="s2">
            <Field label={t("Name")}>
              <TextField placeholder={t("Enter a name")} value={name ?? contact?.name ?? ""} onChangeText={setName} />
            </Field>
            <Text caption color="uiNeutralPlaceholder">
              {t("Only this device keeps the name.")}
            </Text>
          </YStack>
          <YStack gap="s4_5" paddingTop="s3_5">
            {Platform.OS !== "web" && (
              <Button
                secondary
                disabled={picking}
                onPress={() => {
                  pick([]);
                }}
              >
                <Button.Text>{t("Choose from your contacts")}</Button.Text>
                <Button.Icon>
                  <Contact size={20} />
                </Button.Icon>
              </Button>
            )}
            <Button
              primary
              onPress={() => {
                close(name?.trim());
              }}
            >
              <Button.Text>{t("Done")}</Button.Text>
              <Button.Icon>
                <Check size={20} />
              </Button.Icon>
            </Button>
            <Text
              emphasized
              footnote
              textAlign="center"
              color="uiErrorSecondary"
              cursor="pointer"
              opacity="press:0.7"
              role="button"
              aria-label={t("Delete contact")}
              onPress={() => {
                onDelete();
                setName(undefined);
              }}
            >
              {t("Delete contact")}
            </Text>
          </YStack>
        </YStack>
      </SafeView>
    </ModalSheet>
  );
}
