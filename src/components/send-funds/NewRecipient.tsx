import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { Redirect, useLocalSearchParams, useRouter } from "expo-router";

import { toast } from "@tamagui/toast";
import { getTokens, ScrollView, XStack, YStack } from "tamagui";

import { getPixKeyType, isCNPJ, isCPF, PixKeyType } from "@pix.js/qrcode";
import { useForm, useStore } from "@tanstack/react-form";
import { useMutation, useQuery } from "@tanstack/react-query";

import {
  achReference,
  addressFields,
  brlReference,
  clabe,
  eurReference,
  Field,
  FieldInput,
  gbpReference,
  isoCountry,
  mxnReference,
  name256,
  nest,
  optionsFor,
  routing,
  sortCode,
  text,
  ukAccount,
  usAccount,
  validator,
  wireReference,
  type FieldConfig,
} from "./recipientForm";
import Scanner, { ScanError } from "./Scanner";
import TransferTypeSheet from "./TransferTypeSheet";
import { ArrowLeft } from "../../generated/icons/ArrowLeft";
import { ArrowRight } from "../../generated/icons/ArrowRight";
import { Check } from "../../generated/icons/Check";
import { CircleHelp } from "../../generated/icons/CircleHelp";
import { Eye } from "../../generated/icons/Eye";
import { EyeOff } from "../../generated/icons/EyeOff";
import { Info } from "../../generated/icons/Info";
import { Landmark } from "../../generated/icons/Landmark";
import { Zap } from "../../generated/icons/Zap";
import { bridgeRails, isValidCurrency, pandaRails } from "../../utils/currencies";
import { presentArticle } from "../../utils/intercom";
import { isPixKey, parseBRCode, pixAccount, taxDocument } from "../../utils/pix";
import queryClient from "../../utils/queryClient";
import reportError from "../../utils/reportError";
import routeErrors from "../../utils/routeErrors";
import { APIError, createExternalAccount, getRampProviders, origin, type ErrorCode } from "../../utils/server";
import useDraft from "../../utils/useDraft";
import useIsBusiness from "../../utils/useIsBusiness";
import Checkbox from "../shared/Checkbox";
import IconButton from "../shared/IconButton";
import SafeView from "../shared/SafeView";
import SelectSheet from "../shared/SelectSheet";
import Button from "../shared/StyledButton";
import Text from "../shared/Text";
import View from "../shared/View";

export default function NewRecipient() {
  const business = useIsBusiness();
  const { t } = useTranslation();
  const router = useRouter();
  const { currency, provider, scan, step: position } = useLocalSearchParams();

  const step = Number(position) || 1;
  const scanning = scan === "1";
  const [openSelect, setOpenSelect] = useState<string | undefined>();
  const [openInfo, setOpenInfo] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const restored = useDraft(
    `send-funds/new-recipient/${String(currency)}`,
    (): { amount?: string; own?: boolean; values: Record<string, string> } => ({
      amount,
      own,
      values: form.state.values,
    }),
  );
  const [amount, setAmount] = useState(restored?.amount);
  const [own, setOwn] = useState(restored?.own);
  const { data: countryCode } = useQuery<string>({ queryKey: ["user", "country"] });
  const redirectURL = `${origin}/send-funds`;
  const { data: providers } = useQuery({
    queryKey: ["ramp", "providers", countryCode, redirectURL],
    queryFn: () => getRampProviders(countryCode, redirectURL),
    enabled: provider === "panda" && (business || !!countryCode),
    staleTime: 60_000,
  });
  const holder = providers?.panda?.holder;

  useEffect(() => {
    if (!invalid) return;
    const timer = setTimeout(() => setInvalid(false), 2000);
    return () => clearTimeout(timer);
  }, [invalid]);

  const currencyKey = typeof currency === "string" ? currency : "";
  const build = (provider === "panda" ? pandaForms : forms)[currencyKey];

  const allFields = build ? supersetFields(build) : [];
  const variantField = allFields.find((field) => field.variant);
  const defaultValues: Record<string, string> = Object.fromEntries(allFields.map((f) => [f.path, ""]));
  for (const field of allFields) {
    if (field.kind === "select" && (field.path === "accountOwnerType" || field.variant) && field.options?.[0]) {
      defaultValues[field.path] = field.options[0].value;
    }
  }

  const createMutation = useMutation({
    mutationFn: createExternalAccount,
    onSuccess: (newAccount) => {
      queryClient.invalidateQueries({ queryKey: ["ramp", "external-accounts"] }).catch(reportError);
      const usable = newAccount.addressValid !== false;
      if (!usable) {
        toast.warning(t("Contact created, but its details need review before you can send."), { duration: 3000 });
        router.replace({ pathname: "/send-funds/recipients", params: { currency, provider } });
        return;
      }
      toast.success(t("Contact saved successfully"), { duration: 2000 });
      router.push({
        pathname: "/send-funds/send-amount",
        params: { currency, provider, contactId: newAccount.id, ...(amount && { amount }) },
      });
    },
    meta: {
      toast: (error) => {
        const codeMessage = error instanceof APIError && error.text ? errorMessages[error.text] : undefined;
        return [codeMessage ? t(codeMessage) : t("Couldn't create the account. Please try again."), { duration: 3000 }];
      },
    },
    onError: (error) => {
      if (!(error instanceof APIError && error.text && errorMessages[error.text])) reportError(error);
    },
  });

  const form = useForm({
    defaultValues: { ...defaultValues, ...restored?.values },
    onSubmit: ({ value }) => {
      if (!build) return;
      const fields = build({
        ownerType: value.accountOwnerType,
        variant: variantField ? value[variantField.path] : undefined,
      });
      const activePaths = new Set(fields.filter((f) => !f.transient).map((f) => f.path));
      const stripped = Object.fromEntries(Object.entries(value).filter(([k, v]) => v !== "" && activePaths.has(k)));
      if (stripped.account_pixKey && parseBRCode(stripped.account_pixKey)) {
        stripped.account_brCode = stripped.account_pixKey;
        delete stripped.account_pixKey;
      } else if (stripped.account_pixKey && (isCPF(stripped.account_pixKey) || isCNPJ(stripped.account_pixKey))) {
        stripped.account_pixKey = stripped.account_pixKey.replaceAll(/\D/g, "");
      }
      if (stripped.account_documentNumber) {
        stripped.account_documentNumber = stripped.account_documentNumber.replaceAll(/\D/g, "");
      }
      const payload = {
        currency: currencyKey,
        ...(provider === "panda" && { provider, ownAccount }),
        ...nest(stripped),
      };
      createMutation.mutate(payload as Parameters<typeof createExternalAccount>[0]);
    },
  });
  function clear(path: string) {
    form.resetField(path);
    form.setFieldValue(path, defaultValues[path] ?? "", { dontUpdateMeta: true, dontValidate: true }); // cspell:ignore dont
  }

  const currentOwnerType = useStore(form.store, ({ values }) => values.accountOwnerType ?? "");
  const currentVariant = useStore(form.store, ({ values }) => (variantField ? (values[variantField.path] ?? "") : ""));
  const currentCountry = useStore(form.store, ({ values }) => values.address_country ?? "");
  const typedName = useStore(form.store, ({ values }) =>
    values.accountOwnerType === "business" ? values.businessName : `${values.firstName} ${values.lastName}`,
  );
  const ownable = (currentOwnerType || "individual") === (business ? "business" : "individual");
  const ownAccount = ownable && (own ?? (!!holder && normalize(typedName ?? "") === normalize(holder.name)));

  const visibleFields = build ? build({ ownerType: currentOwnerType, variant: currentVariant }) : [];
  const steps = getSteps(visibleFields);
  const currentStep = steps[step - 1];
  const totalSteps = steps.length;
  const isLastStep = step === totalSteps;

  const canContinue = useStore(form.store, ({ values, fieldMeta }) => {
    if (!currentStep) return false;
    return currentStep.fields.every((field) => {
      const value = values[field.path];
      if (!field.optional && !value) return false;
      if (value && validator(field)({ value })) return false;
      const meta = fieldMeta[field.path];
      if (meta?.errors.some((error) => !!error)) return false;
      return true;
    });
  });

  if (typeof currency !== "string" || !isValidCurrency(currency) || !build || !currentStep) {
    return <Redirect href="/send-funds" />;
  }

  function fill(path: string, value?: string) {
    if (!value) return false;
    const field = allFields.find((f) => f.path === path);
    if (!field || validator(field)({ value })) return false;
    form.setFieldValue(path, value);
    return true;
  }

  if (scanning) {
    return (
      <Scanner
        onClose={() => {
          if (router.canGoBack()) router.back();
          else router.setParams({ scan: undefined });
        }}
        onScan={(data) => {
          const code = parseBRCode(data);
          if (!code) {
            setInvalid(true);
            return false;
          }
          if (!(code.type === "static" && fill("account_pixKey", code.key))) fill("account_pixKey", code.brCode);
          for (const [path, value] of Object.entries({
            accountOwnerName: code.ownerName,
            address_city: code.city,
            address_country: code.country,
            address_postalCode: code.postalCode,
            ...(code.type === "static" && { account_documentNumber: code.key, reference: code.txId }),
          })) {
            fill(path, value);
          }
          setAmount(code.type === "static" && code.value ? code.value.toFixed(2) : undefined);
          router.setParams({ scan: undefined });
          return true;
        }}
      >
        {invalid && <ScanError>{t("This QR code isn't a PIX code. Try another one.")}</ScanError>}
      </Scanner>
    );
  }

  const openField = openSelect ? currentStep.fields.find((f) => f.path === openSelect) : undefined;
  const info = currentStep.fields.some((field) => field.info);

  return (
    <SafeView fullScreen backgroundColor="backgroundMild" keyboard>
      <View gap="s5" fullScreen padded>
        <XStack gap="s3_5" justifyContent="space-between" alignItems="center">
          <IconButton
            icon={ArrowLeft}
            aria-label={t("Back")}
            onClose={() => {
              if (step > 1) {
                router.setParams({ step: step > 2 ? String(step - 1) : undefined });
                return;
              }
              if (router.canGoBack()) router.back();
              else router.replace("/send-funds");
            }}
          />
          <Text emphasized subHeadline primary>
            {t("Send / {{currency}}", { currency })}
          </Text>
          <IconButton
            icon={CircleHelp}
            aria-label={t("Help")}
            onPress={() => {
              presentArticle(business ? "18925774" : "8950801").catch(reportError);
            }}
          />
        </XStack>

        {totalSteps > 1 && (
          <XStack gap="s2" justifyContent="center">
            {steps.map((_, index) => (
              <View
                // eslint-disable-next-line @eslint-react/no-array-index-key -- stable order, fixed length
                key={index}
                width="s8"
                height="s2"
                borderRadius="r1"
                backgroundColor={index + 1 <= step ? "interactiveBaseBrandDefault" : "borderNeutralSoft"}
              />
            ))}
          </XStack>
        )}

        <ScrollView flex={1} showsVerticalScrollIndicator={false}>
          <YStack flex={1} gap="s5">
            <YStack gap="s2">
              <XStack gap="s2" alignItems="center">
                <Text title3 emphasized primary>
                  {t(currentStep.title)}
                </Text>
                {info && (
                  <IconButton
                    icon={Info}
                    size={getTokens().iconSize.md.val}
                    color="interactiveBaseBrandDefault"
                    aria-label={t("More info")}
                    onPress={() => {
                      setOpenInfo(true);
                    }}
                  />
                )}
              </XStack>
              {currentStep.subtitle && (
                <Text footnote color="uiNeutralPlaceholder">
                  {t(currentStep.subtitle)}
                </Text>
              )}
            </YStack>

            <YStack gap="s4">
              {currentStep.fields.map((field) => (
                <form.Field key={field.path} name={field.path} validators={{ onChange: validator(field) }}>
                  {({ state: { value, meta }, handleChange }) => {
                    function change(next: string) {
                      handleChange(next);
                      if (next === value) return;
                      if (field.kind === "option" || field.path === "account_pixKey") clear("reference");
                      if (field.path === "account_pixKey") setAmount(undefined);
                    }
                    const code = field.path === "account_pixKey" ? parseBRCode(value) : undefined;
                    const error = meta.isTouched ? meta.errors[0] : value ? validator(field)({ value }) : undefined;
                    const input = code ? (
                      <BRCodeField value={value} name={code.ownerName} />
                    ) : (
                      <FieldInput
                        field={field}
                        value={value}
                        country={currentCountry}
                        onChange={change}
                        onOpen={() => {
                          setOpenSelect(field.path);
                        }}
                      />
                    );
                    return field.kind === "option" ? (
                      input
                    ) : (
                      <Field
                        label={t(field.label)}
                        optional={field.optional}
                        error={typeof error === "string" ? error : undefined}
                      >
                        {input}
                        {field.path === "account_pixKey" && <AccountHint value={value} code={code} />}
                      </Field>
                    );
                  }}
                </form.Field>
              ))}
              {provider === "panda" &&
                ownable &&
                currentStep.fields.some(({ path }) => path === "firstName" || path === "businessName") && (
                  <XStack
                    gap="s3"
                    alignItems="center"
                    cursor="pointer"
                    role="checkbox"
                    aria-checked={ownAccount}
                    onPress={() => {
                      setOwn(!ownAccount);
                    }}
                  >
                    <Checkbox checked={ownAccount}>
                      <Checkbox.Indicator>
                        <Check size={16} color="white" />
                      </Checkbox.Indicator>
                    </Checkbox>
                    <Text secondary caption flex={1}>
                      {business
                        ? t("This bank account is under my company's name")
                        : t("This bank account is under my name")}
                    </Text>
                  </XStack>
                )}
            </YStack>
          </YStack>
        </ScrollView>

        <Button
          primary
          disabled={!canContinue || createMutation.isPending}
          loading={createMutation.isPending}
          onPress={() => {
            if (!isLastStep) {
              router.setParams({ step: String(step + 1) });
              return;
            }
            form.handleSubmit().catch(reportError);
          }}
        >
          <Button.Text>{t("Continue")}</Button.Text>
          <Button.Icon>
            <ArrowRight />
          </Button.Icon>
        </Button>
      </View>

      {openField &&
        (openField.kind === "country" || openField.kind === "select" || openField.kind === "subdivision") && (
          <SelectSheet
            open
            onClose={() => {
              setOpenSelect(undefined);
            }}
            title={openField.kind === "country" ? t("Select a country") : t(openField.label)}
            options={optionsFor(openField, currentCountry).map((o) => ({ label: t(o.label), value: o.value }))}
            value={form.getFieldValue(openField.path)}
            onChange={(newValue) => {
              form.setFieldValue(openField.path, newValue);
              if (openField.path === "address_country") clear("address_state");
            }}
            heightPercent={openField.kind === "select" ? undefined : 70}
            searchable={openField.kind !== "select"}
          />
        )}

      {info && (
        <TransferTypeSheet
          free={provider === "panda"}
          open={openInfo}
          onClose={() => {
            setOpenInfo(false);
          }}
        />
      )}
    </SafeView>
  );
}

type Step = { fields: FieldConfig[]; subtitle?: string; title: string };

const pixKeyLabels: Record<PixKeyType, string> = {
  [PixKeyType.Cpf]: "CPF",
  [PixKeyType.Cnpj]: "CNPJ",
  [PixKeyType.Email]: "Email",
  [PixKeyType.Phone]: "Phone number",
  [PixKeyType.Evp]: "Random key",
};

const errorMessages: Partial<Record<ErrorCode, string>> = {
  "not approved": "Your KYC isn't approved for this currency",
  ...routeErrors,
  "not started": "Bank transfers setup incomplete",
  "no credential": "Session expired, please log in again",
  "external account already exists": "This bank account is already on your list",
  "transfer not found": "This contact needs to be recreated before you can send",
  "invalid bank name": "Bank name not accepted, try a different one",
  "postal code required": "Postal code is required for this country",
  "invalid routing number": "Routing number not found, check it and try again",
};

const ownerName: FieldConfig = {
  path: "accountOwnerName",
  label: "Beneficiary name",
  placeholder: "Enter beneficiary's full name",
  kind: "text",
  validate: name256,
};
const bankName: FieldConfig = {
  path: "bankName",
  label: "Bank name",
  placeholder: "Enter bank name",
  kind: "text",
  validate: name256,
};
const ownerTypeSelect: FieldConfig = {
  path: "accountOwnerType",
  label: "Beneficiary type",
  placeholder: "Select",
  kind: "select",
  options: [
    { value: "individual", label: "Individual" },
    { value: "business", label: "Business" },
  ],
};
const businessName: FieldConfig = {
  path: "businessName",
  label: "Business name",
  placeholder: "Enter business name",
  kind: "text",
  validate: text,
};
const firstName: FieldConfig = {
  path: "firstName",
  label: "First name",
  placeholder: "Enter beneficiary's first name",
  kind: "text",
  validate: text,
};
const lastName: FieldConfig = {
  path: "lastName",
  label: "Last name",
  placeholder: "Enter beneficiary's last name",
  kind: "text",
  validate: text,
};

function nameFields(ownerType?: string): FieldConfig[] {
  return ownerType === "business" ? [businessName] : [firstName, lastName];
}

function AccountHint({ value, code }: { code: ReturnType<typeof parseBRCode>; value: string }) {
  const { t } = useTranslation();
  const trimmed = value.trim();
  if (!code) {
    if (!isPixKey(trimmed)) return null;
    return (
      <Text footnote color="uiNeutralPlaceholder">
        {t("PIX key · {{type}}", { type: t(pixKeyLabels[getPixKeyType(trimmed)]) })}
      </Text>
    );
  }
  if (code.type !== "dynamic" || !code.oneTime) return null;
  return (
    <YStack gap="s1">
      <Text footnote color="uiWarningSecondary">
        {t("One-time charge")}
      </Text>
      <Text caption color="uiNeutralPlaceholder">
        {t("The saved contact may stop working once it's paid.")}
      </Text>
    </YStack>
  );
}

function BRCodeField({ value, name }: { name?: string; value: string }) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);
  return (
    <XStack
      backgroundColor="backgroundSoft"
      borderRadius="r3"
      borderWidth={1}
      borderColor="borderNeutralSoft"
      alignItems="center"
      overflow="hidden"
    >
      {revealed ? (
        <Text flex={1} padding="s3" caption secondary userSelect="text">
          {value}
        </Text>
      ) : (
        <Text flex={1} padding="s3" numberOfLines={1}>
          {name ? t("BR Code · {{name}}", { name }) : t("BR Code")}
        </Text>
      )}
      <View
        backgroundColor="interactiveBaseBrandSoftDefault"
        padding="s3_5"
        alignSelf="stretch"
        justifyContent="center"
        alignItems="center"
        cursor="pointer"
        aria-label={t(revealed ? "Hide BR Code" : "Show BR Code")}
        onPress={() => {
          setRevealed(!revealed);
        }}
      >
        {revealed ? <EyeOff size={24} color="iconBrandDefault" /> : <Eye size={24} color="iconBrandDefault" />}
      </View>
    </XStack>
  );
}

function referenceField(validate: FieldConfig["validate"]): FieldConfig {
  return {
    path: "reference",
    label: "Reference",
    placeholder: "Shown on the beneficiary's statement",
    kind: "text",
    autoCapitalize: "sentences",
    optional: true,
    validate,
  };
}

const forms: Record<string, (d: { ownerType?: string; variant?: string }) => FieldConfig[]> = {
  USD: ({ variant }) => [
    {
      path: "rail",
      label: "Transfer type",
      placeholder: "Select",
      kind: "option",
      variant: true,
      info: true,
      options: [
        { value: "ach", icon: Landmark, ...bridgeRails.ach },
        { value: "wire", icon: Zap, ...bridgeRails.wire },
      ],
    },
    ownerName,
    {
      path: "accountNumber",
      label: "Account number",
      placeholder: "Enter beneficiary's account number",
      kind: "text",
      inputMode: "numeric",
      validate: text,
    },
    {
      path: "routingNumber",
      label: "Routing number",
      placeholder: "Enter beneficiary's routing number",
      kind: "text",
      inputMode: "numeric",
      validate: routing,
    },
    {
      path: "checkingOrSavings",
      label: "Account type",
      placeholder: "Select",
      kind: "select",
      optional: true,
      options: [
        { value: "checking", label: "Checking" },
        { value: "savings", label: "Savings" },
      ],
    },
    bankName,
    ...addressFields({ requireStatePostal: true }),
    variant === "wire"
      ? { ...referenceField(wireReference), multiline: true, optional: false }
      : referenceField(achReference),
  ],
  MXN: () => [
    ownerName,
    {
      path: "clabe",
      label: "CLABE",
      placeholder: "Enter beneficiary's 18-digit CLABE",
      kind: "text",
      inputMode: "numeric",
      validate: clabe,
    },
    bankName,
    ...addressFields(),
    referenceField(mxnReference),
  ],
  EUR: ({ ownerType }) => [
    ownerTypeSelect,
    ownerName,
    ...nameFields(ownerType),
    {
      path: "accountNumber",
      label: "IBAN",
      placeholder: "Enter beneficiary's IBAN",
      kind: "text",
      autoCapitalize: "characters",
      validate: text,
    },
    {
      path: "bic",
      label: "BIC",
      placeholder: "Enter beneficiary's BIC",
      kind: "text",
      autoCapitalize: "characters",
      optional: true,
      validate: text,
    },
    { path: "country", label: "Country", placeholder: "Select country", kind: "country", validate: isoCountry },
    bankName,
    ...addressFields(),
    referenceField(eurReference),
  ],
  GBP: ({ ownerType }) => [
    ownerTypeSelect,
    ownerName,
    ...nameFields(ownerType),
    {
      path: "accountNumber",
      label: "Account number",
      placeholder: "Enter beneficiary's 8-digit account number",
      kind: "text",
      inputMode: "numeric",
      validate: ukAccount,
    },
    {
      path: "sortCode",
      label: "Sort code",
      placeholder: "Enter beneficiary's 6-digit sort code",
      kind: "text",
      inputMode: "numeric",
      validate: sortCode,
    },
    bankName,
    ...addressFields(),
    referenceField(gbpReference),
  ],
  BRL: () => [
    ownerName,
    {
      path: "account_pixKey",
      label: "PIX key or BR Code",
      placeholder: "Enter a key or paste a BR Code",
      kind: "text",
      autoCapitalize: "none",
      validate: pixAccount,
    },
    {
      path: "account_documentNumber",
      label: "Document number",
      placeholder: "Enter beneficiary's document number",
      kind: "text",
      autoCapitalize: "characters",
      optional: true,
      validate: taxDocument,
    },
    bankName,
    ...addressFields(),
    referenceField(brlReference),
  ],
};

function supersetFields(build: (d: { ownerType?: string; variant?: string }) => FieldConfig[]): FieldConfig[] {
  const base = build({});
  const ownerTypes = base.find((f) => f.path === "accountOwnerType")?.options?.map((o) => o.value) ?? [""];
  const variants = base.find((f) => f.variant)?.options?.map((o) => o.value) ?? [""];
  const all = new Map<string, FieldConfig>();
  for (const ownerType of ownerTypes) {
    for (const variant of variants) {
      for (const field of build({ ownerType, variant })) if (!all.has(field.path)) all.set(field.path, field);
    }
  }
  return [...all.values()];
}

const pandaForms: Record<string, (d: { ownerType?: string; variant?: string }) => FieldConfig[]> = {
  USD: ({ ownerType }) => [
    {
      path: "rail",
      label: "Transfer type",
      placeholder: "Select",
      kind: "option",
      variant: true,
      info: true,
      options: [
        { value: "ach", icon: Landmark, ...pandaRails.ach },
        { value: "wire", icon: Zap, ...pandaRails.wire },
      ],
    },
    ownerTypeSelect,
    ...nameFields(ownerType),
    {
      path: "accountNumber",
      label: "Account number",
      placeholder: "Enter beneficiary's account number",
      kind: "text",
      inputMode: "numeric",
      validate: usAccount,
    },
    {
      path: "routingNumber",
      label: "Routing number",
      placeholder: "Enter beneficiary's routing number",
      kind: "text",
      inputMode: "numeric",
      validate: routing,
    },
    {
      path: "checkingOrSavings",
      label: "Account type",
      placeholder: "Select",
      kind: "select",
      options: [
        { value: "checking", label: "Checking" },
        { value: "savings", label: "Savings" },
      ],
    },
    { ...bankName, optional: true },
    ...addressFields({ requireStatePostal: true, panda: true }),
  ],
  MXN: ({ ownerType }) => [
    ownerTypeSelect,
    ...nameFields(ownerType),
    {
      path: "clabe",
      label: "CLABE",
      placeholder: "Enter beneficiary's 18-digit CLABE",
      kind: "text",
      inputMode: "numeric",
      validate: clabe,
    },
  ],
};

function getSteps(fields: FieldConfig[]): Step[] {
  const optionSteps = fields
    .filter((field) => field.kind === "option")
    .map((field) => ({ title: field.label, fields: [field] }));
  const rest = fields.filter((field) => field.kind !== "option");
  if (rest.length <= 7) {
    return [...optionSteps, { title: "Add new beneficiary", subtitle: "Enter beneficiary's details", fields: rest }];
  }
  return [
    ...optionSteps,
    {
      title: "Add new beneficiary",
      subtitle: "Enter beneficiary's details",
      fields: rest.filter((field) => isRecipientField(field)),
    },
    { title: "Beneficiary's account details", fields: rest.filter((field) => !isRecipientField(field)) },
  ];
}

function isRecipientField(field: FieldConfig): boolean {
  return field.path === "accountOwnerType" || field.path === "accountOwnerName" || field.path.startsWith("address_");
}

function normalize(value: string) {
  return value.normalize("NFD").replaceAll(/\p{M}/gu, "").toLowerCase().split(/\s+/).filter(Boolean).join(" ");
}
