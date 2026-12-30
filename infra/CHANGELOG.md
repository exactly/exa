# @exactly/infra

## 0.7.3

### Patch Changes

- [#2898](https://github.com/exactly/exa/pull/2898) [`962b3d2`](https://github.com/exactly/exa/commit/962b3d28ce32992fe1447b5794e07825dfc29515) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 drop chat module

## 0.7.2

### Patch Changes

- [#2800](https://github.com/exactly/exa/pull/2800) [`e6e8fb3`](https://github.com/exactly/exa/commit/e6e8fb307fb8c06c967b0fb4ecd76d559343a3a2) Thanks [@pikonha](https://github.com/pikonha)! - 🧱 keep ramp worker up

- [#2076](https://github.com/exactly/exa/pull/2076) [`349855f`](https://github.com/exactly/exa/commit/349855fd6842fd8bae0a49dd8e3269f05739829b) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 add onesignal api keys secret

- [#2873](https://github.com/exactly/exa/pull/2873) [`fe42b1a`](https://github.com/exactly/exa/commit/fe42b1ad56a9471eda2d4166b13494b625879595) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 send client ip header to api

## 0.7.1

### Patch Changes

- [#2862](https://github.com/exactly/exa/pull/2862) [`9f6bcca`](https://github.com/exactly/exa/commit/9f6bcca567799413596ba81c87f1299df2b55363) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 switch sandbox and base sepolia to gcp valkey

- [#2862](https://github.com/exactly/exa/pull/2862) [`ebfb3d9`](https://github.com/exactly/exa/commit/ebfb3d95ddb6d01de211289278fe53c98c56797d) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 switch production and base to gcp valkey

## 0.7.0

### Minor Changes

- [#2111](https://github.com/exactly/exa/pull/2111) [`7a82a88`](https://github.com/exactly/exa/commit/7a82a88092e549bdbbbdf39dfe23e05a718c6506) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 add cloud sql databases

- [#2643](https://github.com/exactly/exa/pull/2643) [`92bd912`](https://github.com/exactly/exa/commit/92bd9120e383f93fe7e634e9e98ca09b28f344af) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 share cloud sql databases between paired stacks

- [#2643](https://github.com/exactly/exa/pull/2643) [`bf3fae0`](https://github.com/exactly/exa/commit/bf3fae04e955ea14b1bc8609e2b04f456f8091eb) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 share sandbox databases with base sepolia

- [#2643](https://github.com/exactly/exa/pull/2643) [`0379ee7`](https://github.com/exactly/exa/commit/0379ee7fde0671b375d90a79039e92882a27b796) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 reach shared databases over private service connect

### Patch Changes

- [#2660](https://github.com/exactly/exa/pull/2660) [`19460a8`](https://github.com/exactly/exa/commit/19460a8e6fda55d488bb75752fa04fd8086a7ee9) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 guard hooks with cloud armor

- [#2694](https://github.com/exactly/exa/pull/2694) [`098663a`](https://github.com/exactly/exa/commit/098663ae3f646b1acc3059b2568a562b9aa5d366) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 let api run maturity worker

- [#2816](https://github.com/exactly/exa/pull/2816) [`7c90151`](https://github.com/exactly/exa/commit/7c901515e282c4e140fbff72965cbf2098214df4) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 enable pay and maturity on sandbox

- [#2661](https://github.com/exactly/exa/pull/2661) [`b11a0e5`](https://github.com/exactly/exa/commit/b11a0e5957b3682c9954f7bf18f486fd79840a2a) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 allow persona webhook ips

- [#2852](https://github.com/exactly/exa/pull/2852) [`aa53a75`](https://github.com/exactly/exa/commit/aa53a75b53bea97bf6df91ba1c57d140d4e4e8bc) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 enable panda on base

- [#2671](https://github.com/exactly/exa/pull/2671) [`1f07278`](https://github.com/exactly/exa/commit/1f0727822d50d6a21e6c099e4e6d97bfc5d73fec) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 allow panda webhook ips

- [#2643](https://github.com/exactly/exa/pull/2643) [`39e918c`](https://github.com/exactly/exa/commit/39e918c8259973bfd9563e1e670aaaddfb20df91) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 add cloud sql databases to production and base

- [#2702](https://github.com/exactly/exa/pull/2702) [`fe1d1e7`](https://github.com/exactly/exa/commit/fe1d1e754fb58993a69b474635da69a19f083d66) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 add gcp valkey per stack pair

- [#2816](https://github.com/exactly/exa/pull/2816) [`61b764d`](https://github.com/exactly/exa/commit/61b764d73aa9bdca31b4f0ff4761375aa4953fbc) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 protect services and jobs from deletion

- [#2816](https://github.com/exactly/exa/pull/2816) [`5e0ab41`](https://github.com/exactly/exa/commit/5e0ab41b6a11af9f2c9fba4e2961218d239e5652) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 enable pay and maturity on production

- [#2852](https://github.com/exactly/exa/pull/2852) [`3fbab5c`](https://github.com/exactly/exa/commit/3fbab5c0892b4972683f05574177ad87984f4942) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 enable panda on production

## 0.6.11

### Patch Changes

- [#2769](https://github.com/exactly/exa/pull/2769) [`509c5cc`](https://github.com/exactly/exa/commit/509c5cc7ed1810320eddc1168f49386e5cfd34c2) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 serve ggm on op sepolia

- [#2742](https://github.com/exactly/exa/pull/2742) [`9e7de75`](https://github.com/exactly/exa/commit/9e7de7586978cb9b7ac99858495ff65f5185ddf6) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 pin rate-limit rule priorities

## 0.6.10

### Patch Changes

- [#2721](https://github.com/exactly/exa/pull/2721) [`5700f09`](https://github.com/exactly/exa/commit/5700f098ede651bbaf75b3a3b2036f516fa04b00) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 remove pay quote rate limit

## 0.6.9

### Patch Changes

- [#2716](https://github.com/exactly/exa/pull/2716) [`0637322`](https://github.com/exactly/exa/commit/0637322a146977d1485962b13e52145cbd09c3d4) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 cap armor ban thresholds at 10000

## 0.6.8

### Patch Changes

- [#2697](https://github.com/exactly/exa/pull/2697) [`e9b534b`](https://github.com/exactly/exa/commit/e9b534b82574ed1afaf74357c6ece3e5424b34fb) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 drop capture groups from armor rule

## 0.6.7

### Patch Changes

- [#2678](https://github.com/exactly/exa/pull/2678) [`79dceea`](https://github.com/exactly/exa/commit/79dceeace16f73d51ef676c19423ca4d0a53eeed) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 let crema confirm worker pool updates

- [#2658](https://github.com/exactly/exa/pull/2658) [`fecb7b2`](https://github.com/exactly/exa/commit/fecb7b20f57b253c066671006cc61b1ca642589d) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 grant persona segment write key

- [#2632](https://github.com/exactly/exa/pull/2632) [`a2858bb`](https://github.com/exactly/exa/commit/a2858bbf0537fe60f3fb4b4df3ca67865c1bc649) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 rate-limit api with cloud armor

- [#2631](https://github.com/exactly/exa/pull/2631) [`eb5df86`](https://github.com/exactly/exa/commit/eb5df86e80e8d4c354227896573a900ab8769867) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 archive logs to cloud storage

- [#2631](https://github.com/exactly/exa/pull/2631) [`5c98642`](https://github.com/exactly/exa/commit/5c9864213dc8764e48f1be199c7c9306ed8024bd) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 exclude crema polling logs

- [#2656](https://github.com/exactly/exa/pull/2656) [`bd9c07f`](https://github.com/exactly/exa/commit/bd9c07f11d48c275955458d3cdaa7829909279ae) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 cut api request timeout to six minutes

- [#2632](https://github.com/exactly/exa/pull/2632) [`7166ab7`](https://github.com/exactly/exa/commit/7166ab784399f173ee8bf7fc2b4cadedbcf36339) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - ⬆️ upgrade pulumi

## 0.6.6

### Patch Changes

- [#2574](https://github.com/exactly/exa/pull/2574) [`7650ed8`](https://github.com/exactly/exa/commit/7650ed89ce605cfb910abf54e4c46c5409d37913) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 enable api on op sepolia and base sepolia

- [#2573](https://github.com/exactly/exa/pull/2573) [`3c5048b`](https://github.com/exactly/exa/commit/3c5048b1f1f1bdb48bafdbd0d8b384178429aaf9) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 run api with long streams

- [#2575](https://github.com/exactly/exa/pull/2575) [`d171229`](https://github.com/exactly/exa/commit/d17122978d1c7650337af4a0ab58a782b4f0af63) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 add load balancer with cdn

- [#2579](https://github.com/exactly/exa/pull/2579) [`3253b7c`](https://github.com/exactly/exa/commit/3253b7c94c3578cd20b879ea5091a35ca773f4d9) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 enable api on base and production

## 0.6.5

### Patch Changes

- [#2476](https://github.com/exactly/exa/pull/2476) [`57628a7`](https://github.com/exactly/exa/commit/57628a744705929e5c712515680dc83b076a535b) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 enable block on every stack

## 0.6.4

### Patch Changes

- [#2475](https://github.com/exactly/exa/pull/2475) [`b3d7962`](https://github.com/exactly/exa/commit/b3d796271a1f6e71767d266f96133cd5ec7bc75a) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 enable activity on every stack

## 0.6.3

### Patch Changes

- [#2442](https://github.com/exactly/exa/pull/2442) [`b79dd55`](https://github.com/exactly/exa/commit/b79dd55e6f8b2544fdcb8a10d0fca78a400427c7) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 extend worker check timeout

## 0.6.2

### Patch Changes

- [#2280](https://github.com/exactly/exa/pull/2280) [`986f48b`](https://github.com/exactly/exa/commit/986f48b2d98de8b470e52c62e1fec0b9e483089d) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 disable pax on production and sandbox

## 0.6.1

### Patch Changes

- [#2261](https://github.com/exactly/exa/pull/2261) [`8529b22`](https://github.com/exactly/exa/commit/8529b226452502a80ff8660e7e87af9eac75f331) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 grant sardine key to activity and ramp hooks

## 0.6.0

### Minor Changes

- [#1227](https://github.com/exactly/exa/pull/1227) [`d58fcec`](https://github.com/exactly/exa/commit/d58fcec81b11f8439dfc8b24e1f2fb8db3bc4f31) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 setup services for api and hooks

## 0.5.0

### Minor Changes

- [#1622](https://github.com/exactly/exa/pull/1622) [`9375b1c`](https://github.com/exactly/exa/commit/9375b1c4a21e390393a0984f4912b979bb70f2ca) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 grant allow worker database access

### Patch Changes

- [#1622](https://github.com/exactly/exa/pull/1622) [`67cafad`](https://github.com/exactly/exa/commit/67cafad2d97c751c44529cb6ba0921124c9a75a5) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 set worker check timeouts per module

## 0.4.1

### Patch Changes

- [#1854](https://github.com/exactly/exa/pull/1854) [`5689285`](https://github.com/exactly/exa/commit/568928525c4590d4cca6081788dbe89b80665963) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 trust base deploys from server tags and base-sepolia deploys from sandbox

## 0.4.0

### Minor Changes

- [#1667](https://github.com/exactly/exa/pull/1667) [`9c2700c`](https://github.com/exactly/exa/commit/9c2700c161447a92e1b6cbd278903d8cb8b5bf27) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 add read-only preview identity

- [#1657](https://github.com/exactly/exa/pull/1657) [`e7bc74d`](https://github.com/exactly/exa/commit/e7bc74d93a0fda319b9629f1da5112ab77251154) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 disable modules per stack

### Patch Changes

- [#1389](https://github.com/exactly/exa/pull/1389) [`ad4f372`](https://github.com/exactly/exa/commit/ad4f37287afc3a68a39b2fcfdc33d7c1da680721) Thanks [@nfmelendez](https://github.com/nfmelendez)! - 🧱 support disabling business

- [#1657](https://github.com/exactly/exa/pull/1657) [`7241e7d`](https://github.com/exactly/exa/commit/7241e7d094dc3f266ac50c27b2572d1d4d6ca970) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🐛 keep base sepolia's meta resources in its own runs

## 0.3.2

### Patch Changes

- [#1694](https://github.com/exactly/exa/pull/1694) [`6a93fac`](https://github.com/exactly/exa/commit/6a93fac6f31915d638ca9591256a3af92522dbde) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 boost cpu while services start

## 0.3.1

### Patch Changes

- [#1673](https://github.com/exactly/exa/pull/1673) [`d6afa98`](https://github.com/exactly/exa/commit/d6afa98de7fbae8e522c9b5ad9b0dd8ed01ea8ab) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 lock deploy tokens to trusted refs

## 0.3.0

### Minor Changes

- [#1225](https://github.com/exactly/exa/pull/1225) [`7dfddc3`](https://github.com/exactly/exa/commit/7dfddc36772ba7f652f771b4369b50c1f1a04875) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 setup credit queue worker

- [#1225](https://github.com/exactly/exa/pull/1225) [`06937bd`](https://github.com/exactly/exa/commit/06937bda6a611cb0642c5c5ecb063536f54c3537) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 setup poke queue worker

- [#1225](https://github.com/exactly/exa/pull/1225) [`719c38e`](https://github.com/exactly/exa/commit/719c38ef60317f844f1475210ca0553d22f75cd6) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 setup allow queue worker

## 0.2.0

### Minor Changes

- [#1252](https://github.com/exactly/exa/pull/1252) [`b02e1ab`](https://github.com/exactly/exa/commit/b02e1ab83c4120c298347861ebf495e7af22f4b4) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 setup chat hook and worker

- [#619](https://github.com/exactly/exa/pull/619) [`27f6fb8`](https://github.com/exactly/exa/commit/27f6fb89729ab5200edeefd565414f7ec7792a4c) Thanks [@aguxez](https://github.com/aguxez)! - 🧱 setup subscribe queue worker

### Patch Changes

- [`c29ba9e`](https://github.com/exactly/exa/commit/c29ba9eaf9bffc6b3efb2f2412b6682ac3ac0133) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 route crema through production vpc

## 0.1.0

### Minor Changes

- [#1220](https://github.com/exactly/exa/pull/1220) [`c8cc43b`](https://github.com/exactly/exa/commit/c8cc43b798bc4d7422fb2c3411adbf4309385680) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 setup refund queue worker

- [#1220](https://github.com/exactly/exa/pull/1220) [`45bf726`](https://github.com/exactly/exa/commit/45bf7261ae23ddd45bfb877a72816adc98ad13fb) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 introduce shared module primitives

- [#1220](https://github.com/exactly/exa/pull/1220) [`825e79d`](https://github.com/exactly/exa/commit/825e79dd3388e751f365321ffe1d3b2b7026e9a1) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🧱 setup meta infra for github automation

### Patch Changes

- [#1220](https://github.com/exactly/exa/pull/1220) [`ad4676a`](https://github.com/exactly/exa/commit/ad4676a0d97d3546d745d4c4136c7c8bfb7d4a07) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🚀 deploy production stack

- [#1220](https://github.com/exactly/exa/pull/1220) [`ad4676a`](https://github.com/exactly/exa/commit/ad4676a0d97d3546d745d4c4136c7c8bfb7d4a07) Thanks [@cruzdanilo](https://github.com/cruzdanilo)! - 🚀 deploy base stack
