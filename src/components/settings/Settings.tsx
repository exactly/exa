import React from "react";
import { useTranslation } from "react-i18next";
import { Alert, Pressable } from "react-native";

import { setStringAsync } from "expo-clipboard";
import { useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { ScrollView, Separator, Spinner, XStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { getPublicClient, sendCalls } from "@wagmi/core/actions";
import { encodeFunctionData, hexToBigInt } from "viem";

import chain, { alchemyChains, webauthnOwnerPluginAbi } from "@exactly/common/generated/chain";
import { indexOf } from "@exactly/common/owners";

import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { Check } from "../../generated/icons/Check";
import { HelpCircle } from "../../generated/icons/HelpCircle";
import { Key } from "../../generated/icons/Key";
import { LogOut } from "../../generated/icons/LogOut";
import { SendHorizontal } from "../../generated/icons/SendHorizontal";
import release from "../../generated/release";
import deployedOptions from "../../utils/deployedOptions";
import { useSubmitCoverage } from "../../utils/e2e";
import { present } from "../../utils/intercom";
import logout from "../../utils/logout";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import { registerOwner } from "../../utils/server";
import { reload, settle } from "../../utils/update";
import useAccount from "../../utils/useAccount";
import useSingleMutation from "../../utils/useSingleMutation";
import exa from "../../utils/wagmi/exa";
import waitForCalls from "../../utils/waitForCalls";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import Text from "../shared/Text";
import View from "../shared/View";

import type { AuthMethod } from "../../utils/queryClient";
import type { Credential } from "@exactly/common/validation";

export default function Settings() {
  const router = useRouter();
  const { t } = useTranslation();
  const { mutate: submitCoverage, isSuccess: coverageSuccess, isError: coverageError } = useSubmitCoverage();
  const { address } = useAccount();
  const { data: method } = useQuery<AuthMethod>({ queryKey: ["method"] });
  const { mutate: addPasskey, isPending: adding } = useSingleMutation({
    mutationFn: async () => {
      if (!address) throw new Error("no account address");
      const { credentialId, x, y } = await registerOwner();
      const data = encodeFunctionData({
        abi: webauthnOwnerPluginAbi,
        functionName: "updateOwnersPublicKeys",
        args: [[{ x: hexToBigInt(x), y: hexToBigInt(y) }], []],
      });
      const networks = await Promise.all(
        [...alchemyChains.values()]
          .filter(({ id, smartAccount }) => smartAccount && id !== chain.id)
          .map(async ({ id }) => {
            try {
              return (await queryClient.fetchQuery(deployedOptions(address, id))) ? [id] : [];
            } catch (error) {
              reportError(error);
              return [];
            }
          }),
      );
      const factory = queryClient.getQueryData<Credential>(["credential"])?.factory;
      if (!factory) throw new Error("no credential");
      for (const chainId of [chain.id, ...networks.flat()]) {
        const client = getPublicClient(exa, { chainId });
        const owner =
          client &&
          (await indexOf(client, factory, address, { x, y }).then(
            () => true,
            () => false,
          ));
        if (owner) continue;
        const { id } = await sendCalls(exa, { chainId, calls: [{ to: address, data }] });
        const { status } = await waitForCalls(exa, id);
        if (status === "failure") throw new Error("failed to add owner");
      }
      queryClient.setQueryData<Credential>(["credential"], (old) => old && { ...old, credentialId, signer: { x, y } });
    },
    onSuccess() {
      toast.success(t("Passkey added"), { duration: 1000 });
    },
    onError(error) {
      if (!reportError(error).authKnown) toast.error(t("Error adding passkey"), { duration: 1000 });
    },
  });
  return (
    <SafeView fullScreen tab>
      <View fullScreen padded gap="s5">
        <View flexDirection="row" gap="s3" justifyContent="space-around" alignItems="center">
          <View position="absolute" left="s0">
            <IconButton
              icon={ArrowLeft}
              aria-label={t("Back")}
              onPress={() => {
                if (router.canGoBack()) {
                  router.back();
                } else {
                  router.dismissTo("/(main)/(home)");
                }
              }}
            />
          </View>
          <Text emphasized subHeadline color="uiNeutralPrimary">
            {t("Settings")}
          </Text>
        </View>
        <ScrollView flex={1}>
          <View gap="s4_5">
            <View borderRadius="r3" borderWidth={1} borderColor="borderNeutralSoft">
              {method === "siwe" ? null : (
                <>
                  <Separator borderColor="borderNeutralSoft" />
                  <Pressable disabled={adding} onPress={() => addPasskey()}>
                    <XStack justifyContent="space-between" alignItems="center" padding="s4">
                      <XStack gap="s3" justifyContent="flex-start" alignItems="center">
                        <Key color="backgroundBrand" />
                        <Text subHeadline color="uiNeutralPrimary">
                          {t("Add passkey")}
                        </Text>
                      </XStack>
                      {adding && <Spinner color="interactiveBaseBrandDefault" />}
                    </XStack>
                  </Pressable>
                </>
              )}
              <Separator borderColor="borderNeutralSoft" />
              <Pressable
                onPress={() => {
                  present().catch(reportError);
                }}
              >
                <XStack justifyContent="space-between" alignItems="center" padding="s4">
                  <XStack gap="s3" justifyContent="flex-start" alignItems="center">
                    <HelpCircle color="backgroundBrand" />
                    <Text subHeadline color="uiNeutralPrimary">
                      {t("Support")}
                    </Text>
                  </XStack>
                </XStack>
              </Pressable>
              <Separator borderColor="borderNeutralSoft" />
              <Pressable
                onPress={() => {
                  const idle = queryClient.isMutating() === 0;
                  logout()
                    .then(async () => {
                      if (!idle) return;
                      await settle();
                      if (!queryClient.getQueryData(["credential"])) await reload("/(auth)");
                    })
                    .catch(reportError);
                }}
              >
                <XStack justifyContent="space-between" alignItems="center" padding="s4">
                  <XStack gap="s3" justifyContent="flex-start" alignItems="center">
                    <LogOut color="interactiveBaseErrorDefault" />
                    <Text subHeadline color="uiNeutralPrimary">
                      {t("Logout")}
                    </Text>
                  </XStack>
                </XStack>
              </Pressable>
            </View>
            {process.env.EXPO_PUBLIC_ENV === "e2e" ? (
              <View borderRadius="r3" borderWidth={1} borderColor="borderNeutralSoft">
                <Separator borderColor="borderNeutralSoft" />
                <Pressable onPress={() => submitCoverage()}>
                  <XStack justifyContent="space-between" alignItems="center" padding="s4">
                    <XStack justifyContent="space-between" flex={1}>
                      <XStack justifyContent="flex-start" alignItems="center" gap="s3">
                        <SendHorizontal color="backgroundBrand" />
                        <Text subHeadline color="uiNeutralPrimary">
                          Submit coverage
                        </Text>
                      </XStack>
                      {(coverageSuccess || coverageError) && (
                        <Pressable aria-label={t("Finished")}>
                          <Check color={coverageSuccess ? "backgroundBrand" : "interactiveBaseErrorDefault"} />
                        </Pressable>
                      )}
                    </XStack>
                  </XStack>
                </Pressable>
              </View>
            ) : null}
            <Pressable
              hitSlop={20}
              onPress={() => {
                setStringAsync(release)
                  .then(() => {
                    Alert.alert(t("Copied"), t("App version has been copied to the clipboard."));
                  })
                  .catch(reportError);
              }}
            >
              <Text footnote color="uiNeutralSecondary" textAlign="center">
                {release}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    </SafeView>
  );
}
