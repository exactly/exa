import buildProperties from "expo-build-properties/plugin";
import type { FontProps } from "expo-font/plugin/build/withFonts";
import splashScreen from "expo-splash-screen/plugin";
import widgets from "expo-widgets/plugin";

import {
  AndroidConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  type ConfigPlugin,
} from "expo/config-plugins";
import { cp } from "node:fs/promises";
import { env } from "node:process";

import metadata from "./package.json";
import versionCode from "./src/generated/versionCode.js";

import type { IntercomPluginProps } from "@intercom/intercom-react-native/lib/typescript/module/expo-plugins/@types";
import type { withSentry } from "@sentry/react-native/expo";
import type { ExpoConfig } from "expo/config";

if (env.EAS_BUILD_RUNNER === "eas-build") env.APP_DOMAIN ??= "web.exactly.app";
if (env.APP_DOMAIN) env.EXPO_PUBLIC_DOMAIN = env.APP_DOMAIN;
env.EXPO_PUBLIC_INTERCOM_APP_ID ??=
  env.APP_DOMAIN === "web.exactly.app" || env.APP_DOMAIN === "base.exactly.app" ? "eknd6y0s" : "pxd0wo85"; // cspell:ignore eknd6y0s
const local = env.APP_DOMAIN === "localhost" || env.APP_DOMAIN === "exa.localhost";
const domain = env.APP_DOMAIN ?? "sandbox.exactly.app";
const associatedDomain = local ? "exa.localhost?mode=developer" : domain;

const wallets = [
  "metamask",
  "trust",
  "rainbow",
  "bnc",
  "okex",
  "okxwallet",
  "bitkeep",
  "safepalwallet",
  "ledgerlive",
  "uniswap",
  "zerion",
  "rabby",
  "robinhood-wallet",
  "krakenwallet",
  "exodus",
  "onekey-wallet",
  "tpoutside",
  "imtokenv2",
  "oneinch",
  "bybitapp",
  "dfw",
  "bitcoincom",
  "bitpay",
  "blockchain-wallet",
  "safe",
  "tangem",
  "roninwallet",
  "backpack",
  "mewwallet",
  "kucoin",
  "unstoppable.money",
  "celo",
]; // cspell:ignore bnc okex okxwallet bitkeep safepalwallet ledgerlive zerion rabby robinhood krakenwallet onekey tpoutside imtokenv2 oneinch bybitapp bitcoincom bitpay tangem roninwallet mewwallet

export default {
  name: "Exa",
  slug: "exactly",
  scheme: "exactly",
  version: metadata.version,
  orientation: "portrait",
  android: {
    package: "app.exactly",
    adaptiveIcon: {
      foregroundImage: "src/assets/icon-adaptive.png",
      monochromeImage: "src/assets/icon-adaptive.png",
      backgroundColor: "#1D1D1D",
    },
    intentFilters: [
      {
        action: "VIEW",
        autoVerify: true,
        category: ["BROWSABLE", "DEFAULT"], // cspell:ignore browsable
        data: [{ scheme: "https", host: domain }],
      },
      { action: "VIEW", category: ["BROWSABLE", "DEFAULT"], data: [{ scheme: "wc" }] },
    ],
    permissions: ["android.permission.CAMERA"],
    userInterfaceStyle: "automatic",
    versionCode,
  },
  ios: {
    icon: "src/assets/exa.icon",
    bundleIdentifier: "app.exactly",
    associatedDomains: [`applinks:${associatedDomain}`, `webcredentials:${associatedDomain}`],
    appleTeamId: env.APPLE_TEAM_ID,
    supportsTablet: false,
    buildNumber: String(versionCode),
    infoPlist: {
      ITSAppUsesNonExemptEncryption: false,
      CFBundleAllowMixedLocalizations: true,
      LSApplicationQueriesSchemes: wallets,
      NSCameraUsageDescription: "Exa uses the camera to scan QR codes and verify your identity.",
      NSFaceIDUsageDescription: "Exa uses Face ID to unlock the app.",
      NSLocationWhenInUseUsageDescription: "Exa uses your location to verify your identity.",
    },
    userInterfaceStyle: "automatic",
  },
  web: { output: "static", favicon: "src/assets/favicon.png" },
  plugins: [
    buildProperties({
      android: {
        packagingOptions: { pickFirst: ["**/libcrypto.so"] },
        manifestQueries: { intent: wallets.map((scheme) => ({ action: "VIEW", data: { scheme } })) },
        extraMavenRepos: ["https://sdk.withpersona.com/android/releases"],
        usesCleartextTraffic: local,
      },
    }),
    splashScreen({
      image: "src/assets/splash.png",
      imageWidth: 96,
      backgroundColor: "#FBFDFC",
      dark: { image: "src/assets/splash-dark.png", backgroundColor: "#171918" },
    }),
    "expo-camera",
    [
      "expo-dev-client",
      env.EXPO_PUBLIC_ENV === "e2e"
        ? { launchMode: "most-recent", toolsButton: false, skipOnboarding: true, showMenuAtLaunch: false }
        : {},
    ],
    [
      "expo-font",
      {
        fonts: ["src/assets/fonts/SplineSansMono-Medium.otf"],
        android: {
          fonts: [
            {
              fontFamily: "Spline Sans",
              path: "src/assets/fonts/SplineSans.ttf",
              fontDefinitions: [300, 400, 500, 600, 700].map((weight) => ({ weight })),
            },
          ],
        },
        ios: { fonts: ["src/assets/fonts/SplineSans.ttf"] },
      } satisfies FontProps,
    ],
    "expo-asset",
    [
      "expo-localization",
      { supportedLocales: ["en", "es", "es-AR", "es-CR", "es-GT", "es-HN", "es-NI", "es-PY", "es-SV", "es-UY", "pt"] },
    ],
    "expo-router",
    "expo-secure-store",
    [
      "@intercom/intercom-react-native",
      {
        appId: env.EXPO_PUBLIC_INTERCOM_APP_ID,
        androidApiKey:
          env.APP_DOMAIN === "web.exactly.app"
            ? "android_sdk-d602d62cbdb9e8e0a6f426db847ddc74d2e26090"
            : "android_sdk-e98928bdde6eeb08efe3c1a1f683756b98fc1ba1",
        iosApiKey:
          env.APP_DOMAIN === "web.exactly.app"
            ? "ios_sdk-ad6831098d9c2d69bd98e92a5ad7a4f030472a92"
            : "ios_sdk-53eec69c747965af2ed69c8e0454b381f04feb86",
      } satisfies IntercomPluginProps,
    ],
    [
      "@sentry/react-native/expo",
      { organization: "exactly", project: "exa" } satisfies Parameters<typeof withSentry>[1],
    ],
    [
      "onesignal-expo-plugin",
      {
        mode: env.NODE_ENV === "production" ? "production" : "development",
        iPhoneDeploymentTarget: "16.4",
        smallIcons: ["src/assets/notifications_default.png"],
        largeIcons: ["src/assets/notifications_default_large.png"],
      },
    ],
    // @ts-expect-error inline plugin
    ((config) =>
      withAndroidManifest(
        withAppBuildGradle(config, (c) => {
          c.modResults.contents = c.modResults.contents.replace(
            /defaultConfig\s*\{/,
            '$& ndk { debugSymbolLevel "FULL" }',
          );
          c.modResults.contents = c.modResults.contents.replace(
            /dependencies\s*\{/,
            '$&\nimplementation(enforcedPlatform("com.squareup.okhttp3:okhttp-bom:4.12.0"))', // cspell:ignore okhttp
          );
          // cspell:ignore ryw objectweb insn invokestatic iconst lconst invokespecial invokevirtual lcom ljava instrumentable
          c.modResults.contents += `
import com.android.build.api.instrumentation.AsmClassVisitorFactory
import com.android.build.api.instrumentation.ClassContext
import com.android.build.api.instrumentation.ClassData
import com.android.build.api.instrumentation.FramesComputationMode
import com.android.build.api.instrumentation.InstrumentationParameters
import com.android.build.api.instrumentation.InstrumentationScope
import org.objectweb.asm.ClassVisitor
import org.objectweb.asm.MethodVisitor
import static org.objectweb.asm.Opcodes.*

class OneSignalFlushMethodVisitor extends MethodVisitor {
  static final String REPO = "com/onesignal/core/internal/operations/impl/OperationRepo"
  final List<Boolean> patched
  OneSignalFlushMethodVisitor(MethodVisitor next, List<Boolean> patched) {
    super(ASM9, next)
    this.patched = patched
  }
  void visitMethodInsn(int opcode, String owner, String name, String descriptor, boolean isInterface) {
    if (owner != REPO || name != "forceExecuteOperations" || descriptor != "()V" || opcode != INVOKEVIRTUAL) {
      super.visitMethodInsn(opcode, owner, name, descriptor, isInterface)
      return
    }
    super.visitInsn(DUP)
    super.visitMethodInsn(opcode, owner, name, descriptor, isInterface)
    super.visitMethodInsn(INVOKESTATIC, REPO, 'access$getWaiter$p', "(L" + REPO + ";)Lcom/onesignal/common/threading/WaiterWithValue;", false)
    super.visitTypeInsn(NEW, REPO + '$LoopWaiterMessage')
    super.visitInsn(DUP)
    super.visitInsn(ICONST_1)
    super.visitInsn(LCONST_0)
    super.visitMethodInsn(INVOKESPECIAL, REPO + '$LoopWaiterMessage', "<init>", "(ZJ)V", false)
    super.visitMethodInsn(INVOKEVIRTUAL, "com/onesignal/common/threading/WaiterWithValue", "wake", "(Ljava/lang/Object;)V", false)
    patched.add(true)
  }
}

class OneSignalFlushClassVisitor extends ClassVisitor {
  final List<Boolean> patched = []
  OneSignalFlushClassVisitor(ClassVisitor next) {
    super(ASM9, next)
  }
  MethodVisitor visitMethod(int access, String name, String descriptor, String signature, String[] exceptions) {
    def visitor = super.visitMethod(access, name, descriptor, signature, exceptions)
    name == "invokeSuspend" ? new OneSignalFlushMethodVisitor(visitor, patched) : visitor
  }
  void visitEnd() {
    if (patched.size() != 1) throw new GradleException("onesignal core changed: " + patched.size() + " hydrate flushes")
    super.visitEnd()
  }
}

class OneSignalRywMethodVisitor extends MethodVisitor {
  final List<Boolean> patched
  OneSignalRywMethodVisitor(MethodVisitor next, List<Boolean> patched) {
    super(ASM9, next)
    this.patched = patched
  }
  void visitMethodInsn(int opcode, String owner, String name, String descriptor, boolean isInterface) {
    if (owner != "com/onesignal/core/internal/config/impl/IdentityVerificationService" || name != "getNewCodePathsRun" || descriptor != "()Z" || opcode != INVOKEVIRTUAL) {
      super.visitMethodInsn(opcode, owner, name, descriptor, isInterface)
      return
    }
    super.visitInsn(POP)
    super.visitInsn(ICONST_1)
    patched.add(true)
  }
}

class OneSignalRywClassVisitor extends ClassVisitor {
  final List<Boolean> patched = []
  OneSignalRywClassVisitor(ClassVisitor next) {
    super(ASM9, next)
  }
  MethodVisitor visitMethod(int access, String name, String descriptor, String signature, String[] exceptions) {
    def visitor = super.visitMethod(access, name, descriptor, signature, exceptions)
    name == "createUser" ? new OneSignalRywMethodVisitor(visitor, patched) : visitor
  }
  void visitEnd() {
    if (patched.size() != 1) throw new GradleException("onesignal core changed: " + patched.size() + " create user ryw gates")
    super.visitEnd()
  }
}

abstract class OneSignalFlush implements AsmClassVisitorFactory<InstrumentationParameters.None> {
  static final String HYDRATE = 'com.onesignal.core.internal.operations.impl.OperationRepo$onJwtConfigHydrated$1'
  static final String CREATE = 'com.onesignal.user.internal.operations.impl.executors.LoginUserOperationExecutor'
  boolean isInstrumentable(ClassData data) {
    data.className == HYDRATE || data.className == CREATE
  }
  ClassVisitor createClassVisitor(ClassContext context, ClassVisitor next) {
    context.currentClassData.className == CREATE ? new OneSignalRywClassVisitor(next) : new OneSignalFlushClassVisitor(next)
  }
}

configurations.configureEach {
  resolutionStrategy.eachDependency {
    if (requested.group == "com.onesignal" && requested.name == "core" && requested.version != "5.11.2")
      throw new GradleException("onesignal core flush patch is for 5.11.2, not " + requested.version)
  }
}

androidComponents {
  onVariants(selector().all()) { variant ->
    variant.instrumentation.transformClassesWith(OneSignalFlush, InstrumentationScope.ALL) {}
    variant.instrumentation.setAsmFramesComputationMode(FramesComputationMode.COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS)
  }
}
`;
          return c;
        }),
        (configWithManifest) => {
          const manifest = configWithManifest.modResults;
          manifest.manifest.$["xmlns:tools"] ??= "http://schemas.android.com/tools";
          const mainApplication = AndroidConfig.Manifest.getMainApplication(manifest);
          if (!mainApplication) return configWithManifest;
          const META_NAME = "com.google.mlkit.vision.DEPENDENCIES"; // cspell:ignore mlkit
          mainApplication["meta-data"] =
            mainApplication["meta-data"]?.filter(({ $ }) => $["android:name"] !== META_NAME) ?? [];
          mainApplication["meta-data"].push({
            $: {
              "android:name": META_NAME,
              "android:value": "ocr,face,barcode,barcode_ui",
              // @ts-expect-error xmlns:tools
              "tools:replace": "android:value",
            },
          });
          configWithManifest.modResults = manifest;
          return configWithManifest;
        },
      )) satisfies ConfigPlugin,
    "expo-app-intents",
    widgets({
      enableAndroid: true,
      enablePushNotifications: true,
      widgets: [
        {
          name: "QuickActions",
          displayName: "Quick actions",
          description: "Deposit, send, pay with QR and open your card.",
          ios: {
            supportedFamilies: ["systemMedium"],
            initialLayout: "src/components/home/widgets.ios.tsx",
          },
          android: {
            minWidth: 250,
            minHeight: 40,
            targetCellHeight: 1,
            resizeMode: "horizontal",
            initialLayout: "src/components/home/widgets.android.tsx",
          },
        },
        {
          name: "PayWithQR",
          displayName: "Pay with QR",
          description: "Open the QR scanner with one tap.",
          ios: {
            supportedFamilies: ["systemSmall", "accessoryCircular"],
            initialLayout: "src/components/home/widgets.ios.tsx",
          },
          android: {
            minWidth: 110,
            minResizeWidth: 40,
            minResizeHeight: 40,
            targetCellWidth: 2,
            initialLayout: "src/components/home/widgets.android.tsx",
          },
        },
        {
          name: "PayMode",
          displayName: "Pay mode",
          description: "See and change how your next purchase is paid.",
          ios: {
            contentMarginsDisabled: true,
            supportedFamilies: [
              "systemSmall",
              "systemMedium",
              "accessoryCircular",
              "accessoryRectangular",
              "accessoryInline",
            ],
            initialLayout: "src/components/home/widgets.ios.tsx",
          },
          android: {
            minWidth: 110,
            targetCellWidth: 2,
            updatePeriodMillis: 60 * 60_000, // cspell:ignore Millis
            initialLayout: "src/components/home/widgets.android.tsx",
          },
        },
      ],
    }),
    // @ts-expect-error inline plugin
    ((config) =>
      withDangerousMod(config, [
        "android",
        async (c) => {
          await cp("src/assets/widgets", `${c.modRequest.platformProjectRoot}/app/src/main/res/drawable`, {
            recursive: true,
          });
          return c;
        },
      ])) satisfies ConfigPlugin,
  ],
  experiments: {
    reactCompiler: true,
    typedRoutes: true,
    inlineModules: { watchedDirectories: ["app-intents", "app-lock"] },
  },
  extra: { eas: { projectId: "06bc0158-d23b-430b-a7e8-802df03c450b" } },
  updates: {
    url: local
      ? `http://localhost:3000/e2e/updates/${env.APP_DOMAIN}`
      : "https://u.expo.dev/06bc0158-d23b-430b-a7e8-802df03c450b",
  },
  runtimeVersion: { policy: "fingerprint" },
  owner: "exactly",
  locales: { es: "src/i18n/native/es.json", pt: "src/i18n/native/pt.json" },
} satisfies ExpoConfig;
