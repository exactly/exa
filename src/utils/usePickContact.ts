import { useTranslation } from "react-i18next";
import { Platform } from "react-native";

import { Contact, ContactField } from "expo-contacts";

import { useMutation } from "@tanstack/react-query";

import reportError from "./reportError";
import { cover } from "./update";

export const legacy = Platform.OS === "android" && Platform.Version < 37;

export default function usePickContact(
  onPick: (contact: {
    emails?: { address?: null | string }[];
    fullName?: null | string;
    phones?: { number?: null | string }[];
  }) => void,
) {
  const { t } = useTranslation();
  return useMutation({
    mutationFn: async (fields: (ContactField.EMAILS | ContactField.PHONES)[]) => {
      const uncover = cover({ native: true });
      try {
        const contact = await Contact.pickDetails([
          ContactField.FULL_NAME,
          ...(legacy && fields.length === 0 ? [ContactField.PHONES] : fields),
        ]);
        if (Platform.OS !== "android") uncover();
        return contact;
      } catch (error: unknown) {
        uncover();
        throw error;
      }
    },
    onSuccess: (contact) => {
      if (contact) onPick(contact);
    },
    onError: (error) => {
      reportError(error);
    },
    meta: { toast: () => [t("Something went wrong. Please try again.")] },
  });
}
