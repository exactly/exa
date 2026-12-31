import { AppState, NativeEventEmitter, NativeModules, Platform } from "react-native";

import { QueryObserver } from "@tanstack/react-query";
import i18n from "i18next";
import { safeParse } from "valibot";

import { Address } from "@exactly/common/validation";

import openBrowser from "./openBrowser";
import queryClient, { hydrated, isServer } from "./queryClient";
import reportError from "./reportError";
import { cover } from "./update";
import { postponeRating } from "./useRating";

import type * as IntercomNative from "@intercom/intercom-react-native";
import type * as IntercomWeb from "@intercom/messenger-js-sdk";

export const { login, loginUnidentified, logout, newMessage, present, presentArticle, presentCollection } = (
  Platform.OS === "web"
    ? () => {
        const { Intercom, boot, show, showArticle, showNewMessage, shutdown, update } =
          require("@intercom/messenger-js-sdk") as typeof IntercomWeb; // eslint-disable-line unicorn/prefer-module
        return {
          login: (userId: string, token: string, expires: number) => {
            if (!appId) return Promise.resolve(false);
            try {
              const session = queryClient.getQueryData<Session>(["intercom"]);
              if (window.Intercom && session?.userId === userId) {
                update({ user_id: userId, intercom_user_jwt: token });
              } else {
                queryClient.removeQueries({ queryKey: ["intercom"] });
                if (window.Intercom && session) shutdown();
                (window.Intercom ? boot : Intercom)({ app_id: appId, user_id: userId, intercom_user_jwt: token });
              }
              queryClient.setQueryData<Session>(["intercom"], { expires, token, userId });
              return Promise.resolve(true);
            } catch (error: unknown) {
              reportError(error);
              return Promise.resolve(false);
            }
          },
          loginUnidentified: () => {
            if (!appId) return Promise.resolve(false);
            if (queryClient.getQueryData(["intercom"])) return Promise.resolve(true);
            (window.Intercom ? boot : Intercom)({ app_id: appId });
            return Promise.resolve(true);
          },
          logout: () => {
            if (window.Intercom) shutdown();
            queryClient.removeQueries({ queryKey: ["intercom"] });
            return Promise.resolve(true);
          },
          present: () => {
            show();
            return Promise.resolve(true);
          },
          presentArticle: (articleId: string) => {
            showArticle(articleId);
            return Promise.resolve(true);
          },
          presentCollection: async (collectionId: string) => {
            const base = (i18n.resolvedLanguage ?? i18n.language).split("-")[0] ?? "en";
            const language = base === "pt" ? "pt-BR" : base;
            await openBrowser(`https://intercom.help/exa-app/${language}/collections/${collectionId}`);
            return true;
          },
          newMessage: (message: string) => {
            showNewMessage(message);
            return Promise.resolve(true);
          },
        };
      }
    : () => {
        const {
          default: Intercom,
          IntercomContent,
          IntercomEvents,
          Space,
        } = require("@intercom/intercom-react-native") as typeof IntercomNative; // eslint-disable-line unicorn/prefer-module
        const events =
          Platform.OS === "ios" ? new NativeEventEmitter(NativeModules.IntercomEventEmitter as never) : undefined;
        new QueryObserver<number>(queryClient, { queryKey: ["lock"] }).subscribe(({ data }) => {
          if (data && queryClient.getQueryData(["intercom"])) Intercom.hideIntercom().catch(reportError);
        });
        const covering = async (show: () => Promise<boolean>) => {
          while (AppState.currentState !== "active") await new Promise((resolve) => setTimeout(resolve, 100));
          if (queryClient.getQueryData<number>(["lock"])) return false;
          const cleanup = [cover({ native: true })];
          const done = () => {
            for (const clean of cleanup.splice(0)) clean();
          };
          if (events) {
            const timeout = setTimeout(done, 5000);
            const shown = events.addListener(IntercomEvents.IntercomWindowDidShow as string, () => {
              clearTimeout(timeout);
            });
            const hidden = events.addListener(IntercomEvents.IntercomWindowDidHide as string, done);
            cleanup.push(
              () => clearTimeout(timeout),
              () => shown.remove(),
              () => hidden.remove(),
            );
          }
          try {
            if (await show()) return true;
          } catch (error: unknown) {
            done();
            throw error;
          }
          done();
          return false;
        };
        const identified = () =>
          Intercom.fetchLoggedInUserAttributes().then(
            ({ userId }) => safeParse(Address, userId).success,
            () => false,
          );
        return {
          login: async (userId: string, token: string, expires: number) => {
            if (!appId) return false;
            try {
              const same = queryClient.getQueryData<Session>(["intercom"])?.userId === userId;
              if (!same) {
                queryClient.removeQueries({ queryKey: ["intercom"] });
                if (await identified()) await Intercom.logout().catch(() => undefined);
              }
              await Intercom.setUserJwt(token);
              if (!same) await Intercom.loginUserWithUserAttributes({ userId });
              queryClient.setQueryData<Session>(["intercom"], { expires, userId });
              return true;
            } catch (error: unknown) {
              reportError(error);
              return false;
            }
          },
          loginUnidentified: async () => {
            if (!appId) return false;
            if (queryClient.getQueryData(["intercom"])) return true;
            if (await identified()) await Intercom.logout();
            return (await Intercom.isUserLoggedIn()) || Intercom.loginUnidentifiedUser();
          },
          logout: async () => {
            await Intercom.logout().catch(reportError);
            queryClient.removeQueries({ queryKey: ["intercom"] });
            return true;
          },
          present: () => {
            postponeRating();
            return covering(() => Intercom.presentSpace(Space.home));
          },
          presentArticle: (articleId: string) =>
            covering(() => Intercom.presentContent(IntercomContent.articleWithArticleId(articleId))),
          presentCollection: (collectionId: string) =>
            covering(() => Intercom.presentContent(IntercomContent.helpCenterCollectionsWithIds([collectionId]))),
          newMessage: (message: string) => {
            postponeRating();
            return covering(() => Intercom.presentMessageComposer(message));
          },
        };
      }
)();

const appId = process.env.EXPO_PUBLIC_INTERCOM_APP_ID;

hydrated.then(
  () => {
    if (isServer) return;
    const saved = queryClient.getQueryData<Session>(["intercom"]);
    if (saved && saved.expires < Date.now()) queryClient.removeQueries({ queryKey: ["intercom"] });
    const auth = queryClient.getQueryData<number>(["auth"]);
    if (!saved && auth !== undefined && auth > Date.now())
      queryClient.setQueryData<Session>(["intercom"], { expires: auth });
    const session = queryClient.getQueryData<Session>(["intercom"]);
    if (Platform.OS !== "web" || !appId || window.Intercom || !session) return;
    const { Intercom } = require("@intercom/messenger-js-sdk") as typeof IntercomWeb; // eslint-disable-line unicorn/prefer-module
    Intercom(
      session.userId && session.token
        ? { app_id: appId, user_id: session.userId, intercom_user_jwt: session.token }
        : { app_id: appId },
    );
  },
  () => undefined,
);

export type Session = { expires: number; token?: string; userId?: string };
