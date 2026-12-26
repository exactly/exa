import React from "react";
import { useTranslation } from "react-i18next";

import { useRouter } from "expo-router";

import { ScrollView, XStack, YStack } from "tamagui";

import { useQuery } from "@tanstack/react-query";
import { useBytecode } from "wagmi";

import chain from "@exactly/common/generated/chain";

import Step from "./Step";
import documents from "../../assets/images/documents.webp";
import { ArrowDownToLine } from "../../generated/icons/ArrowDownToLine";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { CreditCard } from "../../generated/icons/CreditCard";
import { IdCard } from "../../generated/icons/IdCard";
import errorToast from "../../utils/errorToast";
import { newMessage, presentArticle } from "../../utils/intercom";
import reportError from "../../utils/reportError";
import { refusal, type CardDetails, type KYCStatus } from "../../utils/server";
import useAccount from "../../utils/useAccount";
import useBack from "../../utils/useBack";
import useBeginKYC from "../../utils/useBeginKYC";
import useIsBusiness from "../../utils/useIsBusiness";
import useKYC from "../../utils/useKYC";
import useOnboardingSteps from "../../utils/useOnboardingSteps";
import IconButton from "../shared/IconButton";
import Image from "../shared/Image";
import SafeView from "../shared/SafeView";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function GettingStarted() {
  const { t } = useTranslation();
  const router = useRouter();
  const back = useBack();
  const { address: account } = useAccount();
  const { data: bytecode } = useBytecode({ address: account, chainId: chain.id, query: { enabled: !!account } });
  const { status: kyc, error, isFetched } = useKYC();
  const { mutate: beginKYC, isPending: beginning } = useBeginKYC();
  const steps = useOnboardingSteps({ kyc, isDeployed: !!bytecode });
  const currentStep = steps.find(({ status }) => status === "pending");
  const done = !currentStep && kyc === "approved";
  const business = useIsBusiness();
  const { data: card } = useQuery<CardDetails>({ queryKey: ["card", "details"], enabled: done && !business });
  const { data: application } = useQuery<KYCStatus>({
    queryKey: ["kyc", "panda"],
    enabled: done && !business && card === null,
  });
  const refused = card === null ? refusal(application) : undefined;
  const header = isFetched && !error ? currentStep : undefined;
  return (
    <SafeView
      fullScreen
      backgroundColor={header ? "backgroundBrandSoft" : "backgroundSoft"}
      {...(!done && { paddingBottom: "s0" })}
    >
      <View gap="s4_5" fullScreen>
        <View gap="s4_5" padded paddingBottom="s0">
          <View flexDirection="row" gap="s3_5" justifyContent="space-around" alignItems="center">
            <View position="absolute" left="s0">
              <IconButton
                icon={ArrowLeft}
                aria-label={t("Back")}
                onBack={() => {
                  back(() => {
                    router.dismissTo("/(main)/(home)");
                  });
                }}
              />
            </View>
            <Text color="uiNeutralPrimary" emphasized subHeadline>
              {t("Getting started")}
            </Text>
          </View>
        </View>
        <ScrollView flex={1} showsVerticalScrollIndicator={false} contentContainerStyle={{ flexGrow: 1 }}>
          {header && (
            <CurrentStep id={header.id} approved={kyc === "approved"} beginKYC={beginKYC} beginning={beginning} />
          )}
          <YStack
            backgroundColor="backgroundSoft"
            paddingHorizontal="s5"
            paddingTop="s7"
            paddingBottom={done ? "s5" : "s7"}
            gap="s6"
            flex={1}
          >
            {done && refused ? (
              <YStack flex={1} justifyContent="center" gap="s4">
                <Text emphasized title3 color="uiBrandSecondary" textAlign="center">
                  {refused === "region"
                    ? t("We can’t issue cards for your ID’s issuing country or country of residence yet")
                    : t("We can’t issue a card for your account")}
                </Text>
                <Text subHeadline color="uiNeutralSecondary" textAlign="center">
                  {t("You can still add funds and send.")}
                </Text>
              </YStack>
            ) : done && card === null && application?.code === "processing" ? (
              <>
                <YStack flex={1} justifyContent="center" gap="s6">
                  <Image source={documents} contentFit="contain" width="100%" aspectRatio={1} paddingHorizontal="s7" />
                  <YStack gap="s4">
                    <Text emphasized title textAlign="center" color="interactiveTextBrandDefault">
                      {t("Verification in review")}
                    </Text>
                    <Text subHeadline color="uiNeutralSecondary" textAlign="center">
                      {t("We’re reviewing the documents you submitted. This usually takes 2 to 3 business days.")}
                    </Text>
                  </YStack>
                </YStack>
                <Button
                  primary
                  onPress={() => {
                    router.dismissTo("/(main)/(home)");
                  }}
                >
                  <Button.Text>{t("Go home")}</Button.Text>
                  <Button.Icon>
                    <ArrowRight />
                  </Button.Icon>
                </Button>
              </>
            ) : done ? (
              <>
                <YStack flex={1} justifyContent="center" gap="s4">
                  <Text emphasized title3 color="uiBrandSecondary" textAlign="center">
                    {t("Activate your new Exa Card")}
                  </Text>
                  <Text subHeadline color="uiNeutralSecondary" textAlign="center">
                    {t("Almost there! Activate your Exa Card to start spending your onchain assets instantly.")}
                  </Text>
                </YStack>
                <Button
                  primary
                  onPress={() => {
                    router.dismissTo({ pathname: "/card", params: { activate: "true" } });
                  }}
                >
                  <Button.Text>{t("Activate Exa Card")}</Button.Text>
                  <Button.Icon>
                    <CreditCard />
                  </Button.Icon>
                </Button>
              </>
            ) : (
              <>
                <YStack gap="s4">
                  <Text emphasized headline primary>
                    {t("Remaining steps")}
                  </Text>
                  <Text footnote secondary>
                    {t("You’re almost set to start using the Exa Card")}
                  </Text>
                </YStack>
                <YStack gap="s4">
                  {steps.map(({ id, status, title }) => (
                    <Step
                      key={id}
                      title={t(title, { chain: chain.name })}
                      status={status}
                      tag={
                        status === "review"
                          ? t("IN REVIEW")
                          : status === "failed"
                            ? t("VERIFICATION FAILED")
                            : undefined
                      }
                      {...(id === "verify-identity" && {
                        icon: <IdCard size={20} strokeWidth={2} color="uiBrandSecondary" />,
                        description:
                          status === "review"
                            ? t("We’re reviewing the documents you submitted. This usually takes 2 to 3 business days.")
                            : status === "failed"
                              ? t(
                                  "This may be due to missing or incorrect information. Please contact support to resolve it.",
                                )
                              : t(
                                  "To enable the Exa Card, we need to verify your identity and that you’re 18 or older.",
                                ),
                        action: status === "failed" ? t("Contact support") : t("Learn more about KYC process"),
                        onPress: () => {
                          (status === "failed"
                            ? newMessage(t("My identity verification failed. Can you help me?"))
                            : presentArticle("9448693")
                          ).catch(reportError);
                        },
                      })}
                      {...(id === "add-funds" && {
                        icon: <ArrowDownToLine size={20} strokeWidth={2} color="uiBrandSecondary" />,
                        description:
                          kyc === "approved"
                            ? t("Transfer from your bank, or deposit digital assets on {{chain}}.", {
                                chain: chain.name,
                              })
                            : t(
                                "Your Exa Card only works with funds on this network. Deposits on other networks won’t count until they’re bridged.",
                              ),
                        action: t("Learn more about collateral"),
                        onPress: () => {
                          presentArticle("8950805").catch(reportError);
                        },
                      })}
                    />
                  ))}
                </YStack>
              </>
            )}
          </YStack>
        </ScrollView>
      </View>
    </SafeView>
  );
}

function CurrentStep({
  id,
  approved,
  beginKYC,
  beginning,
}: {
  approved: boolean;
  beginKYC: ReturnType<typeof useBeginKYC>["mutate"];
  beginning: boolean;
  id: "add-funds" | "create-account" | "verify-identity";
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const addFunds = id === "add-funds";
  return (
    <YStack gap="s6" borderBottomWidth={1} borderBottomColor="borderBrandSoft" padding="s4">
      <YStack gap="s4">
        <XStack>
          {addFunds ? (
            <ArrowDownToLine size={32} color="uiBrandSecondary" />
          ) : (
            <IdCard size={32} color="uiBrandSecondary" />
          )}
        </XStack>
        <Text emphasized title3 color="uiBrandSecondary">
          {addFunds
            ? approved
              ? t("Add funds to activate your Exa Card")
              : t("Add funds on {{chain}}", { chain: chain.name })
            : t("Verify your identity")}
        </Text>
      </YStack>
      <YStack>
        <Text subHeadline color="uiNeutralSecondary">
          {addFunds
            ? approved
              ? t(
                  "Bank transfers arrive as USDC automatically. Digital assets need to be sent on {{chain}}. Deposits on other networks won’t count until they’re bridged.",
                  { chain: chain.name },
                )
              : t(
                  "Your Exa Card only works with funds on this network. Deposits on other networks won’t count until they’re bridged.",
                )
            : t(
                "Verifying your identity grants you access to our onchain Exa Card, enabling you to easily spend your digital assets. You must be 18 or older to get the card.",
              )}
        </Text>
      </YStack>
      <YStack>
        <Button
          primary
          marginTop="s4"
          marginBottom="s5"
          loading={beginning}
          disabled={beginning}
          onPress={() => {
            if (addFunds) {
              router.navigate("/add-funds");
              return;
            }
            beginKYC(undefined, {
              onSuccess(result) {
                if (result.status === "complete") router.dismissTo("/(main)/(home)");
              },
              onError(error) {
                errorToast(error, t("Error verifying identity"), { duration: 1000 });
                reportError(error);
              },
            });
          }}
        >
          <Button.Text>{addFunds ? t("Add funds") : t("Begin verifying")}</Button.Text>
          <Button.Icon>{addFunds ? <ArrowDownToLine /> : <IdCard />}</Button.Icon>
        </Button>
      </YStack>
    </YStack>
  );
}
