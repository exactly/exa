import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { toast } from "@tamagui/toast";
import { Spinner, XStack, YStack } from "tamagui";

import { ErrorBoundary } from "@sentry/react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { formatUnits, isAddressEqual, zeroAddress, type Address } from "viem";
import { useConnection } from "wagmi";

import chain from "@exactly/common/generated/chain";
import shortenHex from "@exactly/common/shortenHex";

import Badge from "./Badge";
import { Check } from "../../generated/icons/Check";
import { ChevronDown } from "../../generated/icons/ChevronDown";
import { Fingerprint } from "../../generated/icons/Fingerprint";
import { PencilLine } from "../../generated/icons/PencilLine";
import { PlugZap } from "../../generated/icons/PlugZap";
import { RefreshCw } from "../../generated/icons/RefreshCw";
import { ShieldCheck } from "../../generated/icons/ShieldCheck";
import { TriangleAlert } from "../../generated/icons/TriangleAlert";
import { X } from "../../generated/icons/X";
import {
  abandon,
  back,
  chains,
  connect,
  end,
  finish,
  pair,
  reject,
  restore,
  send,
  sign,
  type App,
  type Ask,
  type CallsRequest,
  type MessageRequest,
  type Proposal,
  type Session,
  type State,
  type TypedRequest,
  type Verification,
} from "../../utils/apps";
import errorToast from "../../utils/errorToast";
import formatTokenAmount from "../../utils/formatTokenAmount";
import { lifiTokensOptions } from "../../utils/lifi";
import {
  costOptions,
  fields,
  payment,
  permits,
  previewOptions,
  readMessage,
  tokenOptions,
  unlimited,
  worsened,
  type Approval,
} from "../../utils/preview";
import queryClient from "../../utils/queryClient";
import reportError, { classifyError } from "../../utils/reportError";
import useOutage from "../../utils/useOutage";
import useSingleMutation from "../../utils/useSingleMutation";
import exaConfig from "../../utils/wagmi/exa";
import AssetLogo from "../shared/AssetLogo";
import Callout from "../shared/Callout";
import ChainLogo from "../shared/ChainLogo";
import ModalSheet, { Scroll, ScrollView } from "../shared/ModalSheet";
import SafeView from "../shared/SafeView";
import Skeleton from "../shared/Skeleton";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function AppSheet() {
  const { t } = useTranslation();
  const { address } = useConnection({ config: exaConfig });
  const { data: state = idle } = useQuery<State>({ queryKey: ["apps", "state"] });
  const { data: sessions } = useQuery<Session[]>({ queryKey: ["apps", "sessions"] });
  const { data: proposals } = useQuery<Proposal[]>({ queryKey: ["apps", "proposals"] });
  const active = !!sessions?.length || !!proposals?.length;
  useEffect(() => {
    if (address && active) restore().catch(reportError);
  }, [address, active]);
  const { asks: [ask] = [], declined, link, pairing } = state;
  useEffect(() => {
    if (address && link) pair(link);
  }, [address, link]);
  const [shown, setShown] = useState<{ ask?: Ask; pairing?: State["pairing"]; turn: number }>({ turn: 0 });
  if ((ask ?? pairing) && (shown.ask !== ask || shown.pairing !== pairing)) {
    setShown({ ask, pairing, turn: ask && shown.ask && shown.ask.id !== ask.id ? shown.turn + 1 : shown.turn });
  }
  const [stage, setStage] = useState<{ id?: number; name: "busy" | "sent" }>();
  const current = stage && stage.id === ask?.id ? stage.name : undefined;
  const { mutate: decline } = useMutation({ mutationFn: reject, onError: (error) => reportError(error) });
  const { mutate: disconnect } = useMutation({ mutationFn: end, onError: (error) => reportError(error) });
  return (
    <ModalSheet
      key={shown.turn}
      open={!!address && !!(ask ?? pairing)}
      dismissible={current !== "busy"}
      onClose={() => {
        if (!ask) abandon();
        else if (current === "sent") finish(ask.id);
        else decline(ask);
      }}
      scrollsUnderInset
    >
      <Scroll>
        <SafeView
          borderTopLeftRadius="r4"
          borderTopRightRadius="r4"
          backgroundColor="backgroundSoft"
          paddingHorizontal="s5"
          paddingTop="web:s5"
        >
          {shown.ask ? (
            <ErrorBoundary
              key={shown.ask.id}
              fallback={
                <Unreadable
                  ask={shown.ask}
                  onReject={() => {
                    if (shown.ask) decline(shown.ask);
                  }}
                />
              }
            >
              <Request
                ask={shown.ask}
                onStage={(name) => {
                  const id = shown.ask?.id;
                  setStage((last) => (name ? { id, name } : last?.id === id ? undefined : last));
                }}
                onReject={() => {
                  if (shown.ask) decline(shown.ask);
                }}
              />
            </ErrorBoundary>
          ) : (
            <Pairing failed={shown.pairing?.failed} uri={shown.pairing?.uri} />
          )}
          {!current &&
            shown.ask &&
            shown.ask.type !== "proposal" &&
            declined?.topic === shown.ask.topic &&
            declined.count > 1 && (
              <Button
                transparent
                onPress={() => {
                  if (shown.ask && "topic" in shown.ask) disconnect(shown.ask.topic);
                }}
              >
                <Button.Text textAlign="center" color="uiErrorSecondary">
                  {t("Disconnect {{app}}", { app: shown.ask.app.name })}
                </Button.Text>
              </Button>
            )}
        </SafeView>
      </Scroll>
    </ModalSheet>
  );
}

function Request({ ask, ...actions }: Actions & { ask: Ask }) {
  switch (ask.type) {
    case "calls":
      return <Calls ask={ask} {...actions} />;
    case "message":
      return <Message ask={ask} {...actions} />;
    case "proposal":
      return <Connection ask={ask} {...actions} />;
    case "typed":
      return <Typed ask={ask} {...actions} />;
  }
}

function Unreadable({ ask: { app, check }, onReject }: { ask: Ask; onReject: () => void }) {
  const { t } = useTranslation();
  return (
    <YStack gap="s5">
      <Header app={app} check={check} title={t("We couldn’t read this request")} />
      <Notice tone="error">
        {t("{{app}} sent something that Exa can’t show, so it was blocked.", { app: hostOf(app, check) })}
      </Notice>
      <Button primary onPress={onReject}>
        <Button.Text textAlign="center">{t("Close")}</Button.Text>
      </Button>
    </YStack>
  );
}

function Pairing({ failed, uri }: Partial<NonNullable<State["pairing"]>>) {
  const { t } = useTranslation();
  const offline = useOutage() === "internet" && (!failed || failed === "unreachable");
  return (
    <YStack gap="s6">
      <YStack gap="s5" alignItems="center" paddingTop="s5">
        <View
          width="s9"
          height="s9"
          borderRadius="r6"
          backgroundColor={failed ? "interactiveBaseErrorSoftDefault" : "interactiveBaseBrandSoftDefault"}
          alignItems="center"
          justifyContent="center"
        >
          <PlugZap size={36} color={failed ? "uiErrorSecondary" : "iconBrandDefault"} />
        </View>
        <YStack gap="s3">
          <Text primary title3 centered>
            {offline
              ? t("You’re offline")
              : failed === "unreachable"
                ? t("We couldn’t connect")
                : failed === "invalid"
                  ? t("This link doesn’t work")
                  : failed
                    ? t("This code expired")
                    : t("Connecting to the app")}
          </Text>
          <Text secondary subHeadline centered>
            {offline
              ? t("We’ll connect when you’re back online.")
              : failed === "unreachable"
                ? t("Check your connection, then try again.")
                : failed
                  ? t("Go back to the app and get a new code.")
                  : t("If this takes long, get a new code in the app.")}
          </Text>
        </YStack>
        <View height="s6">{!failed && <Spinner size="small" color="uiBrandSecondary" />}</View>
      </YStack>
      <YStack gap="s3">
        {failed === "unreachable" && uri && (
          <Button
            primary
            onPress={() => {
              pair({ cold: false, uri });
            }}
          >
            <Button.Text>{t("Try again")}</Button.Text>
            <Button.Icon>
              <RefreshCw />
            </Button.Icon>
          </Button>
        )}
        <Button secondary onPress={abandon}>
          <Button.Text textAlign="center">{failed ? t("Close") : t("Cancel")}</Button.Text>
        </Button>
      </YStack>
    </YStack>
  );
}

function Connection({ ask, onReject, onStage }: Actions & { ask: Proposal }) {
  const { t } = useTranslation();
  const { app, chains: ids, check, missing } = ask;
  const { isPending, mutate } = useSingleMutation({
    mutationFn: connect,
    onMutate: () => onStage("busy"),
    onSuccess: (done) => {
      if (done) toast.success(t("Connected to {{app}}", { app: app.name }), { duration: 3000 });
      else toast.error(t("This request is no longer valid. Try again in the app."), { duration: 3000 });
    },
    onError: (error) => {
      onStage();
      reportError(error);
      errorToast(error, t("Something went wrong. Please try again."));
    },
  });
  const blocked = check.level === "scam" || missing.length > 0 || ids.length === 0;
  return (
    <YStack gap="s5">
      <Header app={app} check={check} title={t("Connect to {{app}}", { app: app.name })} />
      <Warning app={app} check={check} />
      {check.level !== "scam" && blocked && (
        <Notice tone="error">
          {t("{{app}} needs a network that Exa doesn’t support yet.", { app: hostOf(app, check) })}
        </Notice>
      )}
      {!blocked && (
        <>
          <YStack gap="s4" padding="s4" borderRadius="r4" borderWidth={1} borderColor="borderNeutralSoft">
            <Permission allowed>{t("See your address and balances")}</Permission>
            <Permission allowed>{t("Ask you to approve transactions")}</Permission>
            <Permission>{t("Move your assets without asking you")}</Permission>
          </YStack>
          <Text secondary footnote>
            {t("Sign-ins, messages and token payments work. Some other actions aren’t available yet.")}
          </Text>
          <XStack justifyContent="space-between" alignItems="center" gap="s4">
            <Text secondary footnote>
              {t("Networks")}
            </Text>
            <XStack aria-label={ids.map((id) => networkName(id)).join(", ")}>
              {ids.slice(0, 6).map((id, index) => (
                <View
                  key={id}
                  marginLeft={index ? "-s3" : "s0"}
                  borderWidth={2}
                  borderColor="backgroundSoft"
                  borderRadius="r_0"
                  overflow="hidden"
                >
                  <ChainLogo chainId={id} size={24} />
                </View>
              ))}
              {ids.length > 6 && (
                <Text secondary footnote alignSelf="center" paddingLeft="s2">
                  {`+${ids.length - 6}`}
                </Text>
              )}
            </XStack>
          </XStack>
        </>
      )}
      <Choices
        blocked={blocked}
        icon={<PlugZap />}
        label={t("Connect")}
        loading={isPending}
        risky={check.level === "mismatch"}
        onConfirm={() => {
          mutate(ask);
        }}
        onReject={onReject}
      />
    </YStack>
  );
}

function Message({ ask, ...actions }: Actions & { ask: MessageRequest }) {
  const { t } = useTranslation();
  const { address } = useConnection({ config: exaConfig });
  const { login, text } = readMessage(ask);
  const mismatch = !!login && (login.own || (!!ask.check.host && login.domain !== ask.check.host));
  const foreign = !!login && !(login.address && address && isAddressEqual(login.address, address));
  return (
    <Signature
      ask={ask}
      title={
        login
          ? t("Sign in to {{app}}", { app: login.domain })
          : t("{{app}} asks for your signature", { app: ask.app.name })
      }
      blocked={login?.own}
      risky={mismatch || foreign || (!!login && ask.check.level === "unknown")}
      {...actions}
    >
      {mismatch && (
        <Notice tone="error">
          {t("This sign-in is for {{domain}}, but the request comes from {{host}}. It may be a scam.", {
            domain: login.domain,
            host: hostOf(ask.app, ask.check),
          })}
        </Notice>
      )}
      {foreign && <Notice tone="error">{t("This sign-in is for another account, not yours.")}</Notice>}
      <Box>
        <Text primary footnote userSelect="text">
          {text}
        </Text>
      </Box>
    </Signature>
  );
}

function Typed({ ask, ...actions }: Actions & { ask: TypedRequest }) {
  const { t } = useTranslation();
  const approvals = permits(ask);
  const paid = payment(ask);
  const { data: token } = useQuery({
    ...tokenOptions(ask.chainId, paid?.token ?? zeroAddress),
    enabled: !!paid,
  });
  const rows = (
    <YStack gap="s3">
      {[
        { path: t("Type"), text: ask.data.primaryType },
        ...fields(ask.data.domain, [t("Contract")]),
        ...fields(ask.data.message),
      ].map(({ path, text }, index) => (
        // eslint-disable-next-line @eslint-react/no-array-index-key -- the request never changes
        <YStack key={`${index}${path}`} gap="s1">
          <Text secondary caption>
            {path}
          </Text>
          <Text primary footnote userSelect="text">
            {text}
          </Text>
        </YStack>
      ))}
    </YStack>
  );
  return (
    <Signature
      ask={ask}
      title={
        paid || approvals.length > 0
          ? t("{{app}} asks to use your assets", { app: ask.app.name })
          : t("{{app}} asks for your signature", { app: ask.app.name })
      }
      {...actions}
    >
      {paid || approvals.length > 0 ? (
        <>
          {paid && (
            <YStack gap="s4" padding="s4" borderRadius="r4" borderWidth={1} borderColor="borderNeutralSoft">
              <Change
                address={paid.token}
                amount={-paid.amount}
                chainId={ask.chainId}
                payees={[{ to: paid.to, amount: paid.amount }]}
                {...token}
              />
            </YStack>
          )}
          {approvals.length > 0 && <Allowances approvals={approvals} chainId={ask.chainId} />}
          <Details>{rows}</Details>
        </>
      ) : (
        <Box>{rows}</Box>
      )}
    </Signature>
  );
}

function Signature({
  ask,
  blocked = false,
  children,
  onReject,
  onStage,
  risky = false,
  title,
}: Actions & {
  ask: MessageRequest | TypedRequest;
  blocked?: boolean;
  children: React.ReactNode;
  risky?: boolean;
  title: string;
}) {
  const { t } = useTranslation();
  const { isPending, mutate } = useSingleMutation({
    mutationFn: sign,
    onMutate: () => onStage("busy"),
    onSuccess: (signed) => {
      if (signed) {
        toast.success(t("Signed"), { duration: 2000 });
        return;
      }
      onStage();
      toast.error(t("This request is no longer valid. Try again in the app."), { duration: 3000 });
    },
    onError: (error) => {
      onStage();
      notify(error, t("Something went wrong. Please try again."));
    },
  });
  return (
    <YStack gap="s5">
      <Header app={ask.app} check={ask.check} title={title} />
      <Warning app={ask.app} check={ask.check} />
      {children}
      <Network chainId={ask.chainId} />
      <Choices
        icon={<PencilLine />}
        label={t("Sign")}
        loading={isPending}
        risky={risky || ask.check.level === "mismatch"}
        blocked={blocked || ask.check.level === "scam"}
        onConfirm={() => {
          mutate(ask);
        }}
        onReject={onReject}
      />
    </YStack>
  );
}

function Calls({ ask, onReject, onStage }: Actions & { ask: CallsRequest }) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const { app, calls, chainId, check } = ask;
  const { data: preview, isError, refetch } = useQuery(previewOptions(ask));
  const spend = preview && "spend" in preview ? preview.spend : undefined;
  const { data: estimate, isError: unpriced } = useQuery(costOptions(ask, spend));
  const native = useListed(chainId, zeroAddress);
  const symbol = chains.find(({ id }) => id === chainId)?.nativeCurrency?.symbol ?? "";
  const track = useMutation({
    mutationFn: (outcome: NonNullable<Awaited<ReturnType<typeof send>>["outcome"]>) => outcome,
  });
  const [heard, setHeard] = useState(false);
  const {
    data: result,
    isPending,
    mutate,
  } = useSingleMutation({
    mutationFn: async () => {
      const latest = await queryClient.fetchQuery({ ...previewOptions(ask), staleTime: 0 });
      if (!preview || !("spend" in latest) || worsened(preview, latest)) return { changed: true };
      return send(ask, latest.spend, ({ at, status }) => {
        setHeard(true);
        if (status === "success" && Date.now() - at < 15_000) back(ask);
      });
    },
    onMutate: () => onStage("busy"),
    onSuccess: (sent) => {
      const outcome = "outcome" in sent ? sent.outcome : undefined;
      onStage(outcome && "sent");
      if (outcome) track.mutate(outcome);
      if ("gone" in sent) toast.error(t("This request is no longer valid. Try again in the app."), { duration: 3000 });
    },
    onError: (error) => {
      onStage();
      notify(error, t("Something went wrong. Please try again."));
    },
  });
  if (!track.isIdle) return <Progress app={app} id={ask.id} {...track.data} {...(heard && { unheard: false })} />;
  const shortfall = estimate?.shortfall;
  const opaque = !!preview && "opaque" in preview && !!preview.opaque;
  const stopped = ask.interrupted || (!!preview && ["forbidden", "restricted", "reverted"].includes(preview.status));
  return (
    <YStack gap="s5">
      <Header app={app} check={check} title={t("Review the transaction")} />
      <Warning app={app} check={check} />
      {ask.interrupted ? (
        <Notice tone="warning">
          {t(
            "We couldn’t confirm if this was sent. It may have gone through, so check your activity before you try again.",
          )}
        </Notice>
      ) : isError && !preview ? (
        <YStack gap="s3">
          <Notice tone="warning">{t("We couldn’t check this transaction.")}</Notice>
          <Button
            secondary
            onPress={() => {
              refetch().catch(reportError);
            }}
          >
            <Button.Text>{t("Try again")}</Button.Text>
            <Button.Icon>
              <RefreshCw />
            </Button.Icon>
          </Button>
        </YStack>
      ) : preview ? (
        <>
          {preview.status === "forbidden" && (
            <Notice tone="error">
              {t("This transaction tries to change how your account works. Exa blocked it to protect you.")}
            </Notice>
          )}
          {preview.status === "restricted" && (
            <Notice tone="warning">
              {t(
                "Your Exa account can’t do this in {{app}} yet. You can still sign in, send tokens and sign messages.",
                { app: hostOf(app, check) },
              )}
            </Notice>
          )}
          {preview.status === "reverted" && (
            <Notice tone="error">{t("This transaction would fail, so there’s nothing to approve.")}</Notice>
          )}
          {(preview.status === "decoded" || preview.status === "simulated") && (
            <>
              {opaque && (
                <Notice tone="warning">
                  {check.level === "verified"
                    ? t(
                        "We can’t tell who receives your assets in this transaction. Continue only if you trust {{app}}.",
                        { app: check.host },
                      )
                    : t(
                        "We can’t tell who receives your assets in this transaction. Continue only if you trust where you started it.",
                      )}
                </Notice>
              )}
              {preview.changes.length > 0 ? (
                <YStack gap="s4" padding="s4" borderRadius="r4" borderWidth={1} borderColor="borderNeutralSoft">
                  {preview.changes
                    .toSorted((a, b) => (a.amount < b.amount ? -1 : 1))
                    .map((change) => (
                      <Change key={`${change.address}${change.amount < 0n}`} chainId={chainId} {...change} />
                    ))}
                </YStack>
              ) : (
                preview.approvals.length === 0 &&
                !opaque && (
                  <Notice tone="warning">
                    {check.level === "verified"
                      ? t("This doesn’t move your balances. Continue only if you trust {{app}}.", { app: check.host })
                      : t("This doesn’t move your balances. Continue only if you trust where you started it.")}
                  </Notice>
                )
              )}
              {preview.approvals.length > 0 && <Allowances approvals={preview.approvals} chainId={chainId} />}
            </>
          )}
        </>
      ) : (
        <YStack gap="s4" padding="s4" borderRadius="r4" borderWidth={1} borderColor="borderNeutralSoft">
          {[0, 1].map((index) => (
            <XStack key={index} gap="s3" alignItems="center" justifyContent="space-between">
              <Skeleton width={120} height={20} />
              <Skeleton width={80} height={20} />
            </XStack>
          ))}
        </YStack>
      )}
      {!stopped && result && "changed" in result && (
        <Notice tone="warning">{t("This transaction just changed. Check it again before you confirm.")}</Notice>
      )}
      {shortfall && (
        <Notice tone="warning">
          {t("You need {{amount}} {{symbol}} more on {{network}}.", {
            amount: formatTokenAmount(shortfall.amount, shortfall.token.decimals, language),
            symbol: shortfall.token.symbol,
            network: networkName(chainId),
          })}
        </Notice>
      )}
      <Network chainId={chainId} />
      {!estimate?.owner && !stopped && (preview ?? !isError) && (
        <XStack justifyContent="space-between" alignItems="center">
          <Text secondary footnote>
            {t("Network fee")}
          </Text>
          {estimate || unpriced ? (
            <Text primary footnote emphasized>
              {estimate
                ? chainId === chain.id
                  ? t("Free")
                  : native
                    ? `$${(Number(formatUnits(estimate.cost, native.decimals)) * Number(native.priceUSD)).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                    : `${formatTokenAmount(estimate.cost, 18, language)} ${symbol}`
                : t("Unknown")}
            </Text>
          ) : (
            <Skeleton width={48} height={16} />
          )}
        </XStack>
      )}
      <Details>
        <YStack gap="s4">
          {calls.map(({ data, to, value }, index) => (
            // eslint-disable-next-line @eslint-react/no-array-index-key -- the calls never change
            <YStack key={`${index}${to}`} gap="s1">
              <Text secondary caption>
                {t("Contract")}
              </Text>
              <Text primary footnote userSelect="text">
                {to}
              </Text>
              {!!value && (
                <Text primary footnote userSelect="text">
                  {`${formatTokenAmount(value, 18, language)} ${symbol}`}
                </Text>
              )}
              {data && data !== "0x" && (
                <Text secondary caption userSelect="text">
                  {data}
                </Text>
              )}
            </YStack>
          ))}
        </YStack>
      </Details>
      <Choices
        key={`${isPending}${preview?.status}${opaque}`}
        blocked={check.level === "scam" || stopped}
        disabled={!spend || !!shortfall || !(estimate ?? unpriced)}
        icon={<Fingerprint />}
        label={t("Confirm")}
        loading={isPending}
        risky={opaque || check.level === "mismatch"}
        onConfirm={() => {
          mutate();
        }}
        onReject={onReject}
      />
    </YStack>
  );
}

function Progress({
  app,
  id,
  status,
  unheard,
}: Partial<Awaited<NonNullable<Awaited<ReturnType<typeof send>>["outcome"]>>> & { app: App; id: number }) {
  const { t } = useTranslation();
  const success = status === "success";
  const failure = status === "failure";
  return (
    <YStack gap="s6">
      <YStack gap="s5" alignItems="center" paddingTop="s5">
        <View
          width="s9"
          height="s9"
          borderRadius="r_0"
          alignItems="center"
          justifyContent="center"
          backgroundColor={
            success
              ? "interactiveBaseSuccessSoftDefault"
              : failure
                ? "interactiveBaseErrorSoftDefault"
                : "interactiveBaseBrandSoftDefault"
          }
        >
          {success ? (
            <Check size={36} color="uiSuccessSecondary" />
          ) : failure ? (
            <X size={36} color="uiErrorSecondary" />
          ) : (
            <Spinner color="uiBrandSecondary" />
          )}
        </View>
        <YStack gap="s3">
          <Text primary title3 centered>
            {success ? t("All done") : failure ? t("The transaction failed") : t("Sending your transaction")}
          </Text>
          <Text secondary subHeadline centered>
            {success
              ? unheard
                ? t("This went through, but {{app}} may not know it. Don’t send it again.", { app: app.name })
                : t("You can go back to {{app}}.", { app: app.name })
              : failure
                ? t("Your assets didn’t move. Go back to {{app}} and try again.", { app: app.name })
                : t("You can close this. {{app}} will know when it’s ready.", { app: app.name })}
          </Text>
        </YStack>
      </YStack>
      <Button
        primary={!!status}
        secondary={!status}
        onPress={() => {
          finish(id);
        }}
      >
        <Button.Text textAlign="center">{status ? t("Done") : t("Close")}</Button.Text>
      </Button>
    </YStack>
  );
}

function Header({ app, check, title }: { app: App; check: Verification; title: string }) {
  return (
    <YStack gap="s4" alignItems="center" paddingTop="s5">
      <Badge app={app} large />
      <YStack gap="s2" alignItems="center">
        <Text primary title3 centered>
          {title}
        </Text>
        {!!(check.host || app.host) && (
          <XStack gap="s2" alignItems="center">
            {check.level === "verified" ? (
              <ShieldCheck size={16} color="uiSuccessSecondary" />
            ) : (
              check.level !== "unknown" && <TriangleAlert size={16} color="uiErrorSecondary" />
            )}
            <Text secondary subHeadline flexShrink={1}>
              {hostOf(app, check)}
            </Text>
          </XStack>
        )}
      </YStack>
    </YStack>
  );
}

function Warning({ app, check }: { app: App; check: Verification }) {
  const { t } = useTranslation();
  switch (check.level) {
    case "mismatch":
      return (
        <Notice tone="error">
          {check.host
            ? t("This says it’s {{app}}, but it comes from {{host}}. It may be a scam.", {
                app: app.host || app.name,
                host: check.host,
              })
            : t("This says it’s {{app}}, but we couldn’t confirm it. It may be a scam.", { app: app.host || app.name })}
        </Notice>
      );
    case "scam":
      return <Notice tone="error">{t("This site was reported as a scam. Exa blocked it to protect you.")}</Notice>;
    case "unknown":
      return (
        <Notice tone="warning">
          {app.host
            ? t(
                "We couldn’t confirm this really comes from {{host}}. Continue only if you trust where you started it.",
                { host: app.host },
              )
            : t("We couldn’t confirm where this comes from. Continue only if you trust where you started it.")}
        </Notice>
      );
    case "verified":
      return null;
  }
}

function Notice({ children, tone }: { children: string; tone: "error" | "warning" }) {
  return (
    <Callout
      background={tone === "error" ? "interactiveBaseErrorSoftDefault" : "interactiveBaseWarningSoftDefault"}
      icon={
        <TriangleAlert
          size={16}
          color={tone === "error" ? "interactiveOnBaseErrorSoft" : "interactiveOnBaseWarningSoft"}
        />
      }
    >
      <Text footnote color={tone === "error" ? "interactiveOnBaseErrorSoft" : "interactiveOnBaseWarningSoft"}>
        {children}
      </Text>
    </Callout>
  );
}

function Permission({ allowed = false, children }: { allowed?: boolean; children: string }) {
  const { t } = useTranslation();
  return (
    <XStack gap="s3" alignItems="center" aria-label={`${allowed ? t("Allowed") : t("Not allowed")}: ${children}`}>
      {allowed ? <Check size={20} color="uiSuccessSecondary" /> : <X size={20} color="uiErrorSecondary" />}
      <Text primary subHeadline flex={1}>
        {children}
      </Text>
    </XStack>
  );
}

function Network({ chainId }: { chainId: number }) {
  const { t } = useTranslation();
  return (
    <XStack justifyContent="space-between" alignItems="center">
      <Text secondary footnote>
        {t("Network")}
      </Text>
      <XStack gap="s2" alignItems="center">
        <ChainLogo chainId={chainId} size={20} />
        <Text primary footnote emphasized>
          {networkName(chainId)}
        </Text>
      </XStack>
    </XStack>
  );
}

function Change({
  address,
  amount,
  chainId,
  decimals: onchain,
  payees,
  symbol: name,
}: {
  address: Address;
  amount: bigint;
  chainId: number;
  decimals?: number;
  payees?: { amount: bigint; to: Address }[];
  symbol?: string;
}) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const token = useListed(chainId, address);
  const symbol = token?.symbol ?? name ?? t("Unknown");
  const decimals = onchain ?? token?.decimals;
  const absolute = amount < 0n ? -amount : amount;
  const text = decimals === undefined ? String(absolute) : formatTokenAmount(absolute, decimals, language);
  const usd = token && decimals !== undefined ? (Number(absolute) / 10 ** decimals) * Number(token.priceUSD) : 0;
  return (
    <YStack gap="s3">
      <XStack gap="s3" alignItems="center">
        <AssetLogo chainId={chainId} height={40} width={40} symbol={token?.symbol} uri={token?.logoURI} network />
        <YStack flex={1}>
          <Text secondary caption>
            {amount < 0n ? t("You send") : t("You receive about")}
          </Text>
          <Text primary headline numberOfLines={1}>
            {symbol}
          </Text>
          <Listing address={address} token={token} />
        </YStack>
        <YStack alignItems="flex-end">
          <Text emphasized headline color={amount < 0n ? "uiNeutralPrimary" : "uiSuccessSecondary"}>
            {`${amount < 0n ? "−" : "+"}${text}`}
          </Text>
          {usd > 0 && (
            <Text secondary caption>
              {`$${usd.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
            </Text>
          )}
        </YStack>
      </XStack>
      {payees?.map((payee) => (
        <YStack key={payee.to} gap="s1">
          <XStack gap="s3" justifyContent="space-between">
            <Text secondary caption>
              {t("To")}
            </Text>
            <Text primary caption flexShrink={1} textAlign="right" userSelect="text">
              {payee.to}
            </Text>
          </XStack>
          {payee.amount !== absolute && (
            <Text primary caption emphasized textAlign="right">
              {`${decimals === undefined ? String(payee.amount) : formatTokenAmount(payee.amount, decimals, language)} ${symbol}`}
            </Text>
          )}
        </YStack>
      ))}
    </YStack>
  );
}

function Listing({ address, token }: { address: Address; token: ReturnType<typeof useListed> }) {
  const { t } = useTranslation();
  if (token ?? address === zeroAddress) return null;
  if (token === undefined) return <Skeleton width={120} height={16} />;
  return (
    <Text secondary caption userSelect="text">
      {t("Unlisted token {{address}}", { address })}
    </Text>
  );
}

function Allowances({ approvals, chainId }: { approvals: Approval[]; chainId: number }) {
  const { t } = useTranslation();
  return (
    <YStack gap="s4" padding="s4" borderRadius="r4" borderWidth={1} borderColor="borderNeutralSoft">
      <Text secondary footnote>
        {t("Lets someone else use your assets without asking you again:")}
      </Text>
      {approvals.map((approval) => (
        <Allowance key={`${approval.token}${approval.spender}`} chainId={chainId} {...approval} />
      ))}
    </YStack>
  );
}

function Allowance({ amount, chainId, spender, token: address }: Approval & { chainId: number }) {
  const {
    t,
    i18n: { language },
  } = useTranslation();
  const token = useListed(chainId, address);
  const { data } = useQuery({ ...tokenOptions(chainId, address), enabled: !token });
  const symbol = token?.symbol ?? data?.symbol ?? shortenHex(address, 4, 6);
  const decimals = token?.decimals ?? data?.decimals;
  return (
    <YStack gap="s3">
      <XStack gap="s3" alignItems="center">
        <AssetLogo chainId={chainId} height={40} width={40} symbol={token?.symbol} uri={token?.logoURI} network />
        <YStack flex={1}>
          <Text primary headline numberOfLines={1}>
            {symbol}
          </Text>
          <Listing address={address} token={token} />
        </YStack>
        <Text
          emphasized
          headline
          color={amount === undefined || unlimited(amount) ? "uiWarningSecondary" : "uiNeutralPrimary"}
        >
          {amount === undefined || unlimited(amount)
            ? t("All of it")
            : decimals === undefined
              ? String(amount)
              : t("Up to {{amount}}", { amount: formatTokenAmount(amount, decimals, language) })}
        </Text>
      </XStack>
      <Text secondary caption userSelect="text">
        {t("Used by {{address}}", { address: spender })}
      </Text>
    </YStack>
  );
}

function Details({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <YStack gap="s3">
      <XStack
        role="button"
        aria-expanded={open}
        aria-label={t("Details")}
        justifyContent="space-between"
        alignItems="center"
        cursor="pointer"
        opacity="press:0.7"
        hitSlop={12}
        tabIndex={0}
        onPress={() => {
          setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          setOpen(!open);
        }}
      >
        <Text secondary footnote>
          {t("Details")}
        </Text>
        <View rotate={open ? "180deg" : "0deg"}>
          <ChevronDown size={20} color="uiNeutralSecondary" />
        </View>
      </XStack>
      {open && <Box>{children}</Box>}
    </YStack>
  );
}

function Box({ children }: { children: React.ReactNode }) {
  return (
    <ScrollView
      maxHeight="s14"
      nestedScrollEnabled
      borderRadius="r4"
      backgroundColor="backgroundMild"
      contentContainerStyle={{ padding: "$s4" }}
    >
      {children}
    </ScrollView>
  );
}

function Choices({ blocked = false, ...properties }: React.ComponentProps<typeof Decision> & { blocked?: boolean }) {
  const { t } = useTranslation();
  if (!blocked) return <Decision {...properties} />;
  return (
    <Button primary onPress={properties.onReject}>
      <Button.Text textAlign="center">{t("Close")}</Button.Text>
    </Button>
  );
}

function Decision({
  disabled = false,
  icon,
  label,
  loading,
  onConfirm,
  onReject,
  risky = false,
}: {
  disabled?: boolean;
  icon: React.ComponentProps<typeof Button.Icon>["children"];
  label: string;
  loading: boolean;
  onConfirm: () => void;
  onReject: () => void;
  risky?: boolean;
}) {
  const { t } = useTranslation();
  const [since] = useState(() => Date.now());
  return (
    <YStack gap="s3">
      {risky && (
        <Button primary disabled={loading} onPress={onReject}>
          <Button.Text textAlign="center">{t("Reject")}</Button.Text>
        </Button>
      )}
      <Button
        primary={!risky}
        dangerSecondary={risky}
        loading={loading}
        disabled={disabled || loading}
        onPress={() => {
          if (Date.now() - since > 500) onConfirm();
        }}
      >
        <Button.Text>{risky ? t("Continue anyway") : label}</Button.Text>
        <Button.Icon>{icon}</Button.Icon>
      </Button>
      {!risky && (
        <Button transparent disabled={loading} onPress={onReject}>
          <Button.Text textAlign="center">{t("Reject")}</Button.Text>
        </Button>
      )}
    </YStack>
  );
}

function useListed(chainId: number, address: string) {
  const { data, isError } = useQuery({
    ...lifiTokensOptions,
    select: (tokens) =>
      tokens.find(
        (token) =>
          token.chainId === (chainId as typeof token.chainId) && token.address.toLowerCase() === address.toLowerCase(),
      ) ?? null,
  });
  return data ?? (isError ? null : data);
}

function notify(error: Error, title: string) {
  if (classifyError(error).authKnown) return;
  reportError(error);
  errorToast(error, title);
}

function hostOf(app: App, check: Verification) {
  return check.host || app.host || app.name;
}

function networkName(chainId: number) {
  return chains.find(({ id }) => id === chainId)?.name ?? String(chainId);
}

const idle: State = {};

type Actions = { onReject: () => void; onStage: (name?: "busy" | "sent") => void };
