import { Analytics } from "@segment/analytics-node";
import { captureException } from "@sentry/node";
import { parse } from "valibot";

import { business } from "@exactly/common/tenants";
import { Address, type Hash } from "@exactly/common/validation";

import type { Prettify } from "viem";

export default function segment(key: string) {
  const analytics = new Analytics({ writeKey: key });
  analytics.on("error", (error) => captureException(error, { level: "error" }));
  return { close, identify, track };

  function close() {
    return analytics.closeAndFlush();
  }

  function identify(userId: Address, salt: Address) {
    analytics.identify({ userId, traits: { tenant: tenant(salt) } });
  }

  function track(
    action: Id<
      | { event: "AccountCreated"; properties: Origin }
      | { event: "AccountFunded"; properties: SourceProperty }
      | {
          event: "AuthorizationRejected";
          properties: SourceProperty & {
            cardId: string;
            cardMode: number;
            declinedReason: string;
            merchant: MerchantProperties;
            usdAmount: number;
          };
        }
      | { event: "CardDeleted"; properties: SourceProperty & { cardId: string } }
      | { event: "CardFrozen"; properties: SourceProperty & { cardId: string } }
      | { event: "CardIssued"; properties: SourceProperty & { cardId: string; productId: string } }
      | { event: "CardUnfrozen"; properties: SourceProperty & { cardId: string } }
      | { event: "CompanyApplicationSubmitted"; properties: Origin & { country: string; industry: string } }
      | { event: "CompanyApplicationUpdated"; properties: Origin & { status: string } }
      | {
          event: "Offramp";
          properties: {
            amount: number;
            currency: string;
            provider: "bridge" | "manteca" | "panda";
            source: null | string;
            usdcAmount: number;
          };
        }
      | {
          event: "Onramp";
          properties: {
            amount: number;
            currency: string;
            provider: "bridge" | "manteca" | "panda";
            source: null | string;
            usdcAmount: number;
          };
        }
      | {
          event: "PandaCollectionFailed";
          properties: {
            action: "completed" | "created" | "updated";
            amount: number;
            authorizedAmount?: null | number;
            cardId: string;
            cardMode: number;
            functionName: string;
            id: string;
            knownTransaction: boolean;
            merchant: MerchantProperties;
            reason: string;
            reasonName: string;
            settlement: boolean;
            source: null | string;
            usdAmount: number;
            webhookId: string;
          };
        }
      | { event: "PayCompleted"; messageId: string; properties: PayProperties; timestamp?: Date }
      | {
          event: "PayRefund";
          messageId: string;
          properties: PayProperties & { partial: boolean; reason?: string; type: "automatic" | "merchant" };
          timestamp?: Date;
        }
      | { event: "PayRejected"; messageId: string; properties: PayProperties & { reason?: string }; timestamp?: Date }
      | { event: "RampAccount"; properties: Origin & { provider: "bridge" | "manteca" } }
      | { event: "RampAccountUpdated"; properties: Origin & { provider: "bridge"; status?: string } }
      | {
          event: "TransactionAuthorized";
          properties: SourceProperty & {
            cardId: string;
            cardMode: number;
            merchant: MerchantProperties;
            type: "panda";
            usdAmount: number;
          };
        }
      | {
          event: "TransactionRefund";
          properties: SourceProperty & {
            cardId: string;
            id: string;
            merchant: MerchantProperties;
            type: "partial" | "refund" | "reversal";
            usdAmount: number;
          };
        }
      | {
          event: "TransactionRejected";
          properties: SourceProperty & {
            cardId: string;
            cardMode: number;
            declinedReason?: null | string;
            id: string;
            merchant: MerchantProperties;
            reasonName?: null | string;
            updated: boolean;
            usdAmount: number;
          };
        }
      | {
          event: "VerificationUpdated";
          properties: Origin & { flow: "kyb" | "representative" | "terms"; status: string };
        }
    >,
  ) {
    try {
      analytics.track(action);
    } catch (error) {
      captureException(error, { level: "error" });
    }
  }
}

export function tenant(salt: string) {
  return parse(Address, salt) === business ? "business" : "personal";
}

type MerchantProperties = {
  category?: null | string;
  city?: null | string;
  country?: null | string;
  name: string;
};

type Origin = SourceProperty & { tenant: ReturnType<typeof tenant> };

type PayProperties = SourceProperty & {
  amount?: number;
  currency?: string;
  id: Hash;
  merchant: Partial<Pick<MerchantProperties, "country" | "name">>;
  usdAmount?: number;
};

type SourceProperty = { source: null | string };

type Id<T> = Prettify<T & { messageId?: string; userId: Address }>;
