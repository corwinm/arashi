## [1.47.1](https://github.com/corwinm/arashi/compare/v1.47.0...v1.47.1) (2026-12-31)

### Bug Fixes

- **t3:** read checkout projects via /api/projects in authenticated doctor ([#242](https://github.com/corwinm/arashi/issues/242)) ([92652b3](https://github.com/corwinm/arashi/commit/92652b3f66abe427250277566e33ceac7e9b896e))

## [1.47.0](https://github.com/corwinm/arashi/compare/v1.46.0...v1.47.0) (2026-12-29)

### Features

- **t3:** add lock owner metadata, two-layer locking, and targeted aw t3 reset ([#241](https://github.com/corwinm/arashi/issues/241)) ([875b6a2](https://github.com/corwinm/arashi/commit/875b6a2962a5723d93f3ca0d78b5d90e7766776e)), closes [corwinm/arashi-arashi#393](https://github.com/corwinm/arashi-arashi/issues/393) [corwinm/arashi-arashi#393](https://github.com/corwinm/arashi-arashi/issues/393)

## [1.46.0](https://github.com/corwinm/arashi/compare/v1.45.1...v1.46.0) (2026-12-28)

### Features

- **t3:** add bundled CLI fallback, provider unavailability diagnostics, and Windows CI T3 test coverage ([#240](https://github.com/corwinm/arashi/issues/240)) ([5146b09](https://github.com/corwinm/arashi/commit/5146b098e63510682286eae6f7565cfd933a37f3)), closes [corwinm/arashi-arashi#393](https://github.com/corwinm/arashi-arashi/issues/393)

## [1.45.1](https://github.com/corwinm/arashi/compare/v1.45.0...v1.45.1) (2026-12-24)

### Bug Fixes

- **finish:** resolve the enclosing checkout in bare workspaces ([#239](https://github.com/corwinm/arashi/issues/239)) ([4013c39](https://github.com/corwinm/arashi/commit/4013c3907271f303e0679128bdf4b39153229c51))

## [1.45.0](https://github.com/corwinm/arashi/compare/v1.44.0...v1.45.0) (2026-12-23)

### Features

- support T3 Code desktop launch defaults ([#236](https://github.com/corwinm/arashi/issues/236)) ([a1f41e2](https://github.com/corwinm/arashi/commit/a1f41e2fcd59c1434f1b158b2366083c003b0523))

### Bug Fixes

- **deps:** update Vite to 7.3.8 ([#237](https://github.com/corwinm/arashi/issues/237)) ([668b1a6](https://github.com/corwinm/arashi/commit/668b1a603d3f5ae462f93a018ab7fa51fbb9e71c))
- **finish:** group warnings and distinguish ignored files from edits ([#238](https://github.com/corwinm/arashi/issues/238)) ([7f673aa](https://github.com/corwinm/arashi/commit/7f673aafb066bba205cc58e6a4729cf9fe0f5e2d))

## [1.44.0](https://github.com/corwinm/arashi/compare/v1.43.1...v1.44.0) (2026-12-21)

### Features

- **finish:** summarize cleanup risks and add verbose evidence ([#235](https://github.com/corwinm/arashi/issues/235)) ([95d142d](https://github.com/corwinm/arashi/commit/95d142d48dedc623dd9cd2d507891d3d944bd179))
- support sesh-managed Rex sessions for switch and create ([#234](https://github.com/corwinm/arashi/issues/234)) ([a62e840](https://github.com/corwinm/arashi/commit/a62e840f19be8c27a71a3939819f25490889bbe1)), closes [corwinm/arashi-arashi#400](https://github.com/corwinm/arashi-arashi/issues/400)

## [1.43.1](https://github.com/corwinm/arashi/compare/v1.43.0...v1.43.1) (2026-12-18)

### Bug Fixes

- **finish:** verify local integration for meta repositories without remotes ([#232](https://github.com/corwinm/arashi/issues/232)) ([f3e453b](https://github.com/corwinm/arashi/commit/f3e453be4c132d9a910d383152fb68a176208486)), closes [corwinm/arashi-arashi#406](https://github.com/corwinm/arashi-arashi/issues/406)

## [1.43.0](https://github.com/corwinm/arashi/compare/v1.42.0...v1.43.0) (2026-12-16)

### Features

- **t3:** inspect handoffs, link accepted threads and support standalone create ([#231](https://github.com/corwinm/arashi/issues/231)) ([5e3d2c4](https://github.com/corwinm/arashi/commit/5e3d2c4c8a3ad5183dbc65e855075bca2bd3ae3c))

## [1.42.0](https://github.com/corwinm/arashi/compare/v1.41.0...v1.42.0) (2026-12-14)

### Features

- **launch:** open worktrees in native Rex sessions ([#229](https://github.com/corwinm/arashi/issues/229)) ([8a7ea3e](https://github.com/corwinm/arashi/commit/8a7ea3ee8680be3f7ef766c70214c4e6494ec617)), closes [corwinm/arashi-arashi#401](https://github.com/corwinm/arashi-arashi/issues/401)

### Bug Fixes

- **t3:** launch and reconcile exact checkout tasks on protocol 2 ([#230](https://github.com/corwinm/arashi/issues/230)) ([e5dc8a9](https://github.com/corwinm/arashi/commit/e5dc8a98de901715a78c915da25be647132c5eb6)), closes [corwinm/arashi-arashi#402](https://github.com/corwinm/arashi-arashi/issues/402)

## [1.41.0](https://github.com/corwinm/arashi/compare/v1.40.0...v1.41.0) (2026-12-13)

### Features

- **doctor:** add independent T3 readiness diagnostics ([#211](https://github.com/corwinm/arashi/issues/211)) ([6d9ea58](https://github.com/corwinm/arashi/commit/6d9ea58c19c69ecc497a14112fe0300a53dc8709))
- **launch:** open switch and create tabs in the invoking Rex session ([#228](https://github.com/corwinm/arashi/issues/228)) ([b728f7e](https://github.com/corwinm/arashi/commit/b728f7e74cbe976f873bb48473eeca199485b7a7))

### Bug Fixes

- **deps:** patch both undici security release lines ([#219](https://github.com/corwinm/arashi/issues/219)) ([fc67a20](https://github.com/corwinm/arashi/commit/fc67a20d546a598058e7e1c89d1de5589b571ed2))
- **deps:** patch cross-spawn GHSA-w3gc-668g-rf8f ([#226](https://github.com/corwinm/arashi/issues/226)) ([c4c3c9c](https://github.com/corwinm/arashi/commit/c4c3c9c8a252bc0234ec6ad88c19ccabef437c2b))
- **deps:** patch cross-spawn security advisories ([#223](https://github.com/corwinm/arashi/issues/223)) ([6e35a97](https://github.com/corwinm/arashi/commit/6e35a97a18921fd3c3314872965ebf87115ac016))
- **deps:** patch glob and minimatch advisories ([#222](https://github.com/corwinm/arashi/issues/222)) ([f57c959](https://github.com/corwinm/arashi/commit/f57c9596bd4baa55254ca95f159582959f53a2ed))
- **deps:** patch schema generator glob and minimatch family ([#220](https://github.com/corwinm/arashi/issues/220)) ([b85b196](https://github.com/corwinm/arashi/commit/b85b1963c7b8166dd980a9dd93d28a85c9df590f))
- **deps:** patch tinypool and source-map-js security advisories ([#212](https://github.com/corwinm/arashi/issues/212)) ([c3c6f15](https://github.com/corwinm/arashi/commit/c3c6f15ba66edb38fe055a351bed7aed005a5a6c))
- **deps:** patch Vitest and Vite security advisories ([#216](https://github.com/corwinm/arashi/issues/216)) ([862e246](https://github.com/corwinm/arashi/commit/862e2462d2362f61487c6235607b89f4f4c91c25))
- **deps:** update handlebars security patch ([#214](https://github.com/corwinm/arashi/issues/214)) ([4b4d685](https://github.com/corwinm/arashi/commit/4b4d6853f95dae79f3ebf86e6df222766ffb4858))
- settle URL rewrites and bound Windows fixture cleanup ([#217](https://github.com/corwinm/arashi/issues/217)) ([b108a07](https://github.com/corwinm/arashi/commit/b108a0750e6b96dbc59871dbdac76e1396f2d9f2))

## [1.40.0](https://github.com/corwinm/arashi/compare/v1.39.0...v1.40.0) (2026-10-03)

### Features

- **switch:** hand existing checkouts to native T3 ([#207](https://github.com/corwinm/arashi/issues/207)) ([b39d1dd](https://github.com/corwinm/arashi/commit/b39d1dd41f52d025458697750ad735ebc4ff9d28))

### Bug Fixes

- **cli:** use aw in help examples and hints ([#206](https://github.com/corwinm/arashi/issues/206)) ([ac39e1b](https://github.com/corwinm/arashi/commit/ac39e1b51a096568eae52fbcde21f1966b0bc2a5))
- **switch:** show relative paths for renamed worktrees ([#209](https://github.com/corwinm/arashi/issues/209)) ([c2e64de](https://github.com/corwinm/arashi/commit/c2e64dee030ddb9680c434a3227a9e003142a4ba))

## [1.39.0](https://github.com/corwinm/arashi/compare/v1.38.0...v1.39.0) (2026-09-30)

### Features

- **config:** support user-level defaults and standalone personalization ([#204](https://github.com/corwinm/arashi/issues/204)) ([653ef88](https://github.com/corwinm/arashi/commit/653ef889c9cf43b64e0fc38d5f8fec163b07feb8)), closes [corwinm/arashi-arashi#387](https://github.com/corwinm/arashi-arashi/issues/387)
- replace T3 bridge with native handoff adapter ([#205](https://github.com/corwinm/arashi/issues/205)) ([9406111](https://github.com/corwinm/arashi/commit/940611168e0e30cc0748a4a3c9a12164123c1281)), closes [corwinm/arashi-docs#121](https://github.com/corwinm/arashi-docs/issues/121) [corwinm/arashi-skills#85](https://github.com/corwinm/arashi-skills/issues/85)

### Bug Fixes

- **installer:** avoid GNU awk regexp escape warnings ([#203](https://github.com/corwinm/arashi/issues/203)) ([e696367](https://github.com/corwinm/arashi/commit/e696367e3cc5708044a1deb08ec6d1b836655cff))

## [1.38.0](https://github.com/corwinm/arashi/compare/v1.37.0...v1.38.0) (2026-09-28)

### Features

- **create:** add optional T3 Code handoff ([#202](https://github.com/corwinm/arashi/issues/202)) ([31f9f76](https://github.com/corwinm/arashi/commit/31f9f761cedcad592766243a52c1a1ce8def1e8d))

### Bug Fixes

- show finish assessment before cleanup consent ([#201](https://github.com/corwinm/arashi/issues/201)) ([2286d7a](https://github.com/corwinm/arashi/commit/2286d7a4aec4ef116211b1d44dce1c46402dfa12))

## [1.37.0](https://github.com/corwinm/arashi/compare/v1.36.0...v1.37.0) (2026-09-27)

### Features

- add coordinated workspace finish workflow ([#194](https://github.com/corwinm/arashi/issues/194)) ([f6380e2](https://github.com/corwinm/arashi/commit/f6380e2a80b0b0e7b37d46e57ed3574190e854c5))
- **status:** add local mode and benchmark evidence ([#190](https://github.com/corwinm/arashi/issues/190)) ([b648825](https://github.com/corwinm/arashi/commit/b648825295a5c342b6920be0585711678377b452))

### Bug Fixes

- **finish:** close nested cleanup and output acceptance defects ([#197](https://github.com/corwinm/arashi/issues/197)) ([486cbd0](https://github.com/corwinm/arashi/commit/486cbd08752762974ba0721b90894a0213fdf563))
- update js-yaml security release ([#187](https://github.com/corwinm/arashi/issues/187)) ([afcacc7](https://github.com/corwinm/arashi/commit/afcacc7854155e28bc19c2b8ef81c95fca961ade))
- update Vitest security release ([#186](https://github.com/corwinm/arashi/issues/186)) ([d2d055a](https://github.com/corwinm/arashi/commit/d2d055a6f1df1fdeca5eace3cd167d0e44fa7e8e))
- verify current POSIX ownership manifest ([#182](https://github.com/corwinm/arashi/issues/182)) ([ef74ef3](https://github.com/corwinm/arashi/commit/ef74ef31764415c93ad061f5637bb0471e54fd68))

### Performance Improvements

- add repeatable CLI benchmark harness ([#188](https://github.com/corwinm/arashi/issues/188)) ([60fb3bf](https://github.com/corwinm/arashi/commit/60fb3bf7c488821169e6f84a86e1ad90f87c01c3))
- **completion:** resolve static candidates in shells ([#192](https://github.com/corwinm/arashi/issues/192)) ([ac9a043](https://github.com/corwinm/arashi/commit/ac9a04358db5f6f56143b9ae944322f867eb7ac4)), closes [#362](https://github.com/corwinm/arashi/issues/362)
- **list:** bound enriched probes and skip plain status ([#189](https://github.com/corwinm/arashi/issues/189)) ([166a377](https://github.com/corwinm/arashi/commit/166a377962a421d831c84fb045198e80295ec91d))
- **pull:** bound independent child pulls with --jobs ([#193](https://github.com/corwinm/arashi/issues/193)) ([e9db8ba](https://github.com/corwinm/arashi/commit/e9db8bafcebab9a0c7bf443187f386ff1626d38f))

## [1.36.0](https://github.com/corwinm/arashi/compare/v1.35.1...v1.36.0) (2026-09-04)

### Features

- **hooks:** support per-repository remove scripts ([#181](https://github.com/corwinm/arashi/issues/181)) ([85871dc](https://github.com/corwinm/arashi/commit/85871dcdd3799159abd0f3398043f55391d10dfc))

## [1.35.1](https://github.com/corwinm/arashi/compare/v1.35.0...v1.35.1) (2026-09-02)

### Bug Fixes

- reconcile uninstall completion contracts ([#166](https://github.com/corwinm/arashi/issues/166)) ([eac4d5a](https://github.com/corwinm/arashi/commit/eac4d5aa7d4edecce250cacd1aecfad119b41f1c))

## [1.35.0](https://github.com/corwinm/arashi/compare/v1.34.0...v1.35.0) (2026-08-25)

### Features

- add configurable worktree path budget ([#165](https://github.com/corwinm/arashi/issues/165)) ([5e4db46](https://github.com/corwinm/arashi/commit/5e4db469ae70c8e2b15bc607197ebc92b0163d2c))
- add safe uninstall lifecycle ([#164](https://github.com/corwinm/arashi/issues/164)) ([bfeb10d](https://github.com/corwinm/arashi/commit/bfeb10dfb95623771e016d087461355f6d5da1a4))
- **create:** configure worktree directory naming ([#162](https://github.com/corwinm/arashi/issues/162)) ([77f28ec](https://github.com/corwinm/arashi/commit/77f28eca485a873726608e0f40b91d57c821efac))
- delete configured repositories safely ([#163](https://github.com/corwinm/arashi/issues/163)) ([4e93687](https://github.com/corwinm/arashi/commit/4e93687194ab075efb053f8f4f61457180336b72))

## [1.34.0](https://github.com/corwinm/arashi/compare/v1.33.0...v1.34.0) (2026-08-24)

### Features

- **add:** configure repositories interactively ([#155](https://github.com/corwinm/arashi/issues/155)) ([6a02d7f](https://github.com/corwinm/arashi/commit/6a02d7f0a0495a8a22fdc045735a8a72ee56183e))
- configure existing workspaces interactively ([#157](https://github.com/corwinm/arashi/issues/157)) ([fefa426](https://github.com/corwinm/arashi/commit/fefa426850ad819ae72c1d2a2274586646512fa9))
- **create:** summarize lifecycle hook outcomes ([#151](https://github.com/corwinm/arashi/issues/151)) ([5a4edb4](https://github.com/corwinm/arashi/commit/5a4edb42fe762bc8c3a3eff92e319bd3f0e28602))

### Bug Fixes

- correct configured worktree naming defaults ([#158](https://github.com/corwinm/arashi/issues/158)) ([acd417d](https://github.com/corwinm/arashi/commit/acd417df309d05f0468102ab47f010f6b71efcbe))
- make exact worktree reuse transactional ([#161](https://github.com/corwinm/arashi/issues/161)) ([c012ff0](https://github.com/corwinm/arashi/commit/c012ff0a214beb18b59ca3b2b40a23d4d13ee01f))

## [1.33.0](https://github.com/corwinm/arashi/compare/v1.32.1...v1.33.0) (2026-08-19)

### Features

- use configured bases across branch commands ([#150](https://github.com/corwinm/arashi/issues/150)) ([ed485e3](https://github.com/corwinm/arashi/commit/ed485e3816be71314dea1852a505ab027eb39282))

### Bug Fixes

- prefer aw in installer and help output ([#152](https://github.com/corwinm/arashi/issues/152)) ([dd8a1f5](https://github.com/corwinm/arashi/commit/dd8a1f5bdce373a8c1a099898cb706103e203179))

## [1.32.1](https://github.com/corwinm/arashi/compare/v1.32.0...v1.32.1) (2026-08-18)

### Bug Fixes

- recover malformed managed-ignore provenance ([#146](https://github.com/corwinm/arashi/issues/146)) ([0495806](https://github.com/corwinm/arashi/commit/04958061e44b50d00b4b2f1300ad34940e74c8e4))

## [1.32.0](https://github.com/corwinm/arashi/compare/v1.31.0...v1.32.0) (2026-08-17)

### Features

- materialize configured worktree files ([#144](https://github.com/corwinm/arashi/issues/144)) ([d1372c4](https://github.com/corwinm/arashi/commit/d1372c4f3a17f0d65a71e7584bf017b609d366e0))

### Bug Fixes

- **doctor:** diagnose unavailable upstream tracking ([#143](https://github.com/corwinm/arashi/issues/143)) ([19f595c](https://github.com/corwinm/arashi/commit/19f595ce827cd92bbd830b20c1eaf7219dc47a16))
- verify published alias release after first use ([#140](https://github.com/corwinm/arashi/issues/140)) ([34db2a7](https://github.com/corwinm/arashi/commit/34db2a7757dd94324fdc166fc20aeaf952da33df))

## [1.31.0](https://github.com/corwinm/arashi/compare/v1.30.0...v1.31.0) (2026-08-16)

### Features

- add aw executable alias ([#139](https://github.com/corwinm/arashi/issues/139)) ([a193260](https://github.com/corwinm/arashi/commit/a1932607070b51f8fef76a891d5499a3d19a5006))
- support inline lifecycle hook scripts ([#138](https://github.com/corwinm/arashi/issues/138)) ([cbe588d](https://github.com/corwinm/arashi/commit/cbe588d37e2f9c5ee82587dae43a48e48431b06b))

## [1.30.0](https://github.com/corwinm/arashi/compare/v1.29.0...v1.30.0) (2026-08-15)

### Features

- support configurable create base branches ([#135](https://github.com/corwinm/arashi/issues/135)) ([7049680](https://github.com/corwinm/arashi/commit/70496801bc5948cd8e8a687bc057ea20a2ad8e11))

## [1.29.0](https://github.com/corwinm/arashi/compare/v1.28.0...v1.29.0) (2026-08-15)

### Features

- **add:** coordinate linked parent worktrees ([#132](https://github.com/corwinm/arashi/issues/132)) ([e93ce7e](https://github.com/corwinm/arashi/commit/e93ce7e6d9dbf851b10f270bc0647504238870cd))
- support SSH host alias remotes ([#133](https://github.com/corwinm/arashi/issues/133)) ([09cec4b](https://github.com/corwinm/arashi/commit/09cec4b0e43160d59304641e8ed9e33ab6dba652))

### Bug Fixes

- **remove:** remove configured worktrees child-first ([#131](https://github.com/corwinm/arashi/issues/131)) ([1971529](https://github.com/corwinm/arashi/commit/19715296c8229841f840fb11bd1d1b3a429a9779))
- **remove:** report standalone partial cleanup details ([#134](https://github.com/corwinm/arashi/issues/134)) ([608da7d](https://github.com/corwinm/arashi/commit/608da7d8a117a03ea513ca80096629eff16acd31))

## [1.28.0](https://github.com/corwinm/arashi/compare/v1.27.0...v1.28.0) (2026-08-08)

### Features

- support interactive lifecycle hook input ([#128](https://github.com/corwinm/arashi/issues/128)) ([21a0e8a](https://github.com/corwinm/arashi/commit/21a0e8a8fb732dfc20ca7d677a027afcccaf2b63))

### Bug Fixes

- separate all hook output from spinners ([#129](https://github.com/corwinm/arashi/issues/129)) ([6920f8c](https://github.com/corwinm/arashi/commit/6920f8ca5d626afd48c62cc7656d112afc2538d0))

## [1.27.0](https://github.com/corwinm/arashi/compare/v1.26.2...v1.27.0) (2026-08-07)

### Features

- allow update after GitHub rate limiting ([#126](https://github.com/corwinm/arashi/issues/126)) ([d6424ca](https://github.com/corwinm/arashi/commit/d6424ca7d3e72b62b367408c018672ee18030559))

### Bug Fixes

- separate create hook output from spinner ([#127](https://github.com/corwinm/arashi/issues/127)) ([51e746f](https://github.com/corwinm/arashi/commit/51e746f5759677c216de84f21f65cc7ac737b1a4))
- show Zsh completion candidate names ([#125](https://github.com/corwinm/arashi/issues/125)) ([eb69edc](https://github.com/corwinm/arashi/commit/eb69edcd5e61c7d57caabf0dbfec7c0674009b4a))

## [1.26.2](https://github.com/corwinm/arashi/compare/v1.26.1...v1.26.2) (2026-08-07)

### Bug Fixes

- preserve hook output newlines ([#124](https://github.com/corwinm/arashi/issues/124)) ([a4d185a](https://github.com/corwinm/arashi/commit/a4d185a0e6e24cad4d75e5fa8cd570db42ba20cc))

## [1.26.1](https://github.com/corwinm/arashi/compare/v1.26.0...v1.26.1) (2026-08-07)

### Bug Fixes

- **ci:** provision npm for trusted publishing ([#122](https://github.com/corwinm/arashi/issues/122)) ([c708df7](https://github.com/corwinm/arashi/commit/c708df7f3d1c4f568ef0e861d6299d8e3ff4060e))

## [1.26.0](https://github.com/corwinm/arashi/compare/v1.25.0...v1.26.0) (2026-08-07)

### Features

- add native shell completions ([#120](https://github.com/corwinm/arashi/issues/120)) ([ad2563a](https://github.com/corwinm/arashi/commit/ad2563aca2f7e7fb5c06c9893ef595dcf686eed7))
- **cli:** rationalize command flags ([#118](https://github.com/corwinm/arashi/issues/118)) ([95937c8](https://github.com/corwinm/arashi/commit/95937c895b2daa3484bac05330f722f6d9098e8b))

### Bug Fixes

- resolve macOS IDE bundle launchers ([#119](https://github.com/corwinm/arashi/issues/119)) ([f78acee](https://github.com/corwinm/arashi/commit/f78acee0f75ed6f451e64b17e6e5103923973635))

## [1.25.0](https://github.com/corwinm/arashi/compare/v1.24.1...v1.25.0) (2026-08-05)

### Features

- repair lifecycle hook contracts ([#117](https://github.com/corwinm/arashi/issues/117)) ([eb23848](https://github.com/corwinm/arashi/commit/eb238483915aae036bd4a85ba687043ee38b482a))

### Bug Fixes

- make tab override configured launch defaults ([#115](https://github.com/corwinm/arashi/issues/115)) ([7a83139](https://github.com/corwinm/arashi/commit/7a83139665c4c5d5b8b7a089a0740c03ac5f6990))

## [1.24.1](https://github.com/corwinm/arashi/compare/v1.24.0...v1.24.1) (2026-08-04)

### Bug Fixes

- detach Windows Terminal launches ([#112](https://github.com/corwinm/arashi/issues/112)) ([1d6c8d9](https://github.com/corwinm/arashi/commit/1d6c8d9bf315b5982646666050cc11daa9137c02))
- detect Windows update package managers ([#111](https://github.com/corwinm/arashi/issues/111)) ([8705e92](https://github.com/corwinm/arashi/commit/8705e9268523da3e4469b7220e3145f51df05029))
- reject unsupported Terminal tabs ([#113](https://github.com/corwinm/arashi/issues/113)) ([978975e](https://github.com/corwinm/arashi/commit/978975e463409a6769d6796982f0f2751ed2bf19))
- resolve exact macOS terminal tab targets ([#110](https://github.com/corwinm/arashi/issues/110)) ([e0f7eed](https://github.com/corwinm/arashi/commit/e0f7eed14b64bcd348d17edee5337c4376501dc8))

## [1.24.0](https://github.com/corwinm/arashi/compare/v1.23.0...v1.24.0) (2026-08-04)

### Features

- add tab launch disposition ([#108](https://github.com/corwinm/arashi/issues/108)) ([4fc34fd](https://github.com/corwinm/arashi/commit/4fc34fd2623ba378078b522c6913eac6571e3257))
- support Git Bash Windows installs ([#107](https://github.com/corwinm/arashi/issues/107)) ([7e5d9e1](https://github.com/corwinm/arashi/commit/7e5d9e18487a6b69f0c401ad13d257d8e735de91))

### Bug Fixes

- preserve Windows terminal context when switching ([#106](https://github.com/corwinm/arashi/issues/106)) ([a7e7b24](https://github.com/corwinm/arashi/commit/a7e7b247836a1a491b70b4cf562743d12b3834d6))

## [1.23.0](https://github.com/corwinm/arashi/compare/v1.22.0...v1.23.0) (2026-07-30)

### Features

- add managed Kitty worktree sessions ([#105](https://github.com/corwinm/arashi/issues/105)) ([3d37054](https://github.com/corwinm/arashi/commit/3d370545acf784ec7578a9eedd513b4e9713fb83))

## [1.22.0](https://github.com/corwinm/arashi/compare/v1.21.0...v1.22.0) (2026-07-29)

### Features

- add explicit tmux launch override ([#101](https://github.com/corwinm/arashi/issues/101)) ([28301bb](https://github.com/corwinm/arashi/commit/28301bbc4c62fb606f37e8ed96bb92c43f266d55))
- default bare init worktrees to parent ([#103](https://github.com/corwinm/arashi/issues/103)) ([269badc](https://github.com/corwinm/arashi/commit/269badc6d645914293d8055a016666d3e3027878))
- simplify create launch configuration ([#100](https://github.com/corwinm/arashi/issues/100)) ([c3a102b](https://github.com/corwinm/arashi/commit/c3a102b3aee2354791d06f435fede6363f533c32))

## [1.21.0](https://github.com/corwinm/arashi/compare/v1.20.1...v1.21.0) (2026-07-22)

### Features

- add Herdr workspace launching ([#98](https://github.com/corwinm/arashi/issues/98)) ([b2dcef3](https://github.com/corwinm/arashi/commit/b2dcef355114eedc7457eb34995d8b58bab6ccd0))
- simplify switch mode configuration ([#99](https://github.com/corwinm/arashi/issues/99)) ([74973c3](https://github.com/corwinm/arashi/commit/74973c37bf1d52356fc6c44468f10940864ea9da))

### Bug Fixes

- decouple command contract from release version ([#97](https://github.com/corwinm/arashi/issues/97)) ([2c01ce7](https://github.com/corwinm/arashi/commit/2c01ce70be832158a13110864aaf80b824592b9f))

## [1.20.1](https://github.com/corwinm/arashi/compare/v1.20.0...v1.20.1) (2026-07-16)

### Bug Fixes

- prompt for standalone worktree removal ([#94](https://github.com/corwinm/arashi/issues/94)) ([9b27d3f](https://github.com/corwinm/arashi/commit/9b27d3f2597e8c6ffb11283a246bd65b0c7cfef7))

## [1.20.0](https://github.com/corwinm/arashi/compare/v1.19.2...v1.20.0) (2026-07-15)

### Features

- add cmux workspace launching ([#91](https://github.com/corwinm/arashi/issues/91)) ([1dcfeb9](https://github.com/corwinm/arashi/commit/1dcfeb931fa5113e30deb2488f99c2536eb01828))
- reconcile managed Git ignore rules ([#92](https://github.com/corwinm/arashi/issues/92)) ([8da9064](https://github.com/corwinm/arashi/commit/8da90642de50b0dda414a75a17b499411d49f8d0))
- support zero-config standalone repositories ([#93](https://github.com/corwinm/arashi/issues/93)) ([91acd82](https://github.com/corwinm/arashi/commit/91acd826427ffaa243f5b8f8644430618d23a2bf))

## [1.19.2](https://github.com/corwinm/arashi/compare/v1.19.1...v1.19.2) (2026-07-13)

### Bug Fixes

- reject empty repository filters ([#89](https://github.com/corwinm/arashi/issues/89)) ([6626f1e](https://github.com/corwinm/arashi/commit/6626f1e3510736d7c28c0b60b02049fbf5948812))

## [1.19.1](https://github.com/corwinm/arashi/compare/v1.19.0...v1.19.1) (2026-07-13)

### Bug Fixes

- validate list max depth ([#88](https://github.com/corwinm/arashi/issues/88)) ([5a1cd40](https://github.com/corwinm/arashi/commit/5a1cd4044b37713364d96ed564ccc6f4f132d8af))

## [1.19.0](https://github.com/corwinm/arashi/compare/v1.18.0...v1.19.0) (2026-07-11)

### Features

- add agent handoff reports ([#83](https://github.com/corwinm/arashi/issues/83)) ([67f7036](https://github.com/corwinm/arashi/commit/67f7036bb82e10d5bf0d89fb27bb63764da56fcf))
- add generated CLI command contract ([#84](https://github.com/corwinm/arashi/issues/84)) ([e6175b3](https://github.com/corwinm/arashi/commit/e6175b36acc4907cba739662c3cac3a1f4e55c60))

## [1.18.0](https://github.com/corwinm/arashi/compare/v1.17.0...v1.18.0) (2026-07-09)

### Features

- add arashi exec command ([#79](https://github.com/corwinm/arashi/issues/79)) ([c0ea19f](https://github.com/corwinm/arashi/commit/c0ea19ff2ca3f465b7613a222a827eb4ba516135))
- add coordinated push command ([#80](https://github.com/corwinm/arashi/issues/80)) ([1570c1c](https://github.com/corwinm/arashi/commit/1570c1c9c8af1ce64d1b3b3e2d40c200faf87064))
- add remove dry-run preview ([#78](https://github.com/corwinm/arashi/issues/78)) ([c510924](https://github.com/corwinm/arashi/commit/c5109249a7e287add4d2c1547264c98f938d4677))
- add repository group selection ([#82](https://github.com/corwinm/arashi/issues/82)) ([530d729](https://github.com/corwinm/arashi/commit/530d729c092a8be7c8b75dfd7ef20010d6ca6515))
- add workspace doctor diagnostics ([#81](https://github.com/corwinm/arashi/issues/81)) ([8cc6383](https://github.com/corwinm/arashi/commit/8cc638307724774e559d6b7be90d014235c42a3b))

## [1.17.0](https://github.com/corwinm/arashi/compare/v1.16.0...v1.17.0) (2026-07-03)

### Features

- add Windows PowerShell installer ([#76](https://github.com/corwinm/arashi/issues/76)) ([8319be3](https://github.com/corwinm/arashi/commit/8319be374f5aba71c8780a52d92591ee42b2f51f))

### Bug Fixes

- prompt before direct binary update ([#77](https://github.com/corwinm/arashi/issues/77)) ([a2e1922](https://github.com/corwinm/arashi/commit/a2e192249bc16bd7521644c3c7ff5d73a5d92610))

## [1.16.0](https://github.com/corwinm/arashi/compare/v1.15.0...v1.16.0) (2026-07-02)

### Features

- add prune command ([#75](https://github.com/corwinm/arashi/issues/75)) ([e858344](https://github.com/corwinm/arashi/commit/e858344b9460c13c72964ae167a47d3d9929a00a))

## [1.15.0](https://github.com/corwinm/arashi/compare/v1.14.0...v1.15.0) (2026-06-30)

### Features

- complete partial coordinated worktrees ([#73](https://github.com/corwinm/arashi/issues/73)) ([21c2215](https://github.com/corwinm/arashi/commit/21c2215f71fbbd880d5caeae2eb90d53e6874bef))
- move uncommitted changes between worktrees ([#74](https://github.com/corwinm/arashi/issues/74)) ([239f216](https://github.com/corwinm/arashi/commit/239f21647a3c3a5a4657c45c791acb054cbd3414))

## [1.14.0](https://github.com/corwinm/arashi/compare/v1.13.0...v1.14.0) (2026-06-28)

### Features

- add structured JSON CLI output ([#72](https://github.com/corwinm/arashi/issues/72)) ([6a383e4](https://github.com/corwinm/arashi/commit/6a383e484b119fc21f75cebbdee4c37cb2ad0f90))

## [1.13.0](https://github.com/corwinm/arashi/compare/v1.12.0...v1.13.0) (2026-06-27)

### Features

- add arashi update command ([#70](https://github.com/corwinm/arashi/issues/70)) ([dc682bc](https://github.com/corwinm/arashi/commit/dc682bcf77e8b5f7726184a2a56baaac10e8c387))

## [1.12.0](https://github.com/corwinm/arashi/compare/v1.11.3...v1.12.0) (2026-06-22)

### Features

- install npm binary on first use ([#67](https://github.com/corwinm/arashi/issues/67)) ([639e0b2](https://github.com/corwinm/arashi/commit/639e0b2d743c1b182c81f61c7bba621bbe3d9510))

## [1.11.3](https://github.com/corwinm/arashi/compare/v1.11.2...v1.11.3) (2026-05-20)

### Bug Fixes

- enable npm trusted publishing release plugin ([#63](https://github.com/corwinm/arashi/issues/63)) ([a417c35](https://github.com/corwinm/arashi/commit/a417c35c9ae39be5b485afab4651296d0505084e))
- setup Node 24 for release ([#66](https://github.com/corwinm/arashi/issues/66)) ([c929255](https://github.com/corwinm/arashi/commit/c92925584d79b08fa0a0ee309d8920fc59cc6e1d))
- upgrade semantic-release for trusted publishing ([#64](https://github.com/corwinm/arashi/issues/64)) ([26ea44a](https://github.com/corwinm/arashi/commit/26ea44a0f21f976a3e23f729d28e3ebcf11d5416))
- use npm trusted publishing ([#62](https://github.com/corwinm/arashi/issues/62)) ([e02fdeb](https://github.com/corwinm/arashi/commit/e02fdeb0e2f67fcbe613b68e79967b3b078d4354))

## [1.11.2](https://github.com/corwinm/arashi/compare/v1.11.1...v1.11.2) (2026-05-09)

### Bug Fixes

- windows cli improvements ([#59](https://github.com/corwinm/arashi/issues/59)) ([baaf56c](https://github.com/corwinm/arashi/commit/baaf56cd0914aef88f8fadfd68e7c083a3ce95f9))

## [1.11.1](https://github.com/corwinm/arashi/compare/v1.11.0...v1.11.1) (2026-04-19)

### Bug Fixes

- **release:** pin bun and verify installed binaries ([8eaa18f](https://github.com/corwinm/arashi/commit/8eaa18f3010befe53f08372fe467648d6145d903))

## [1.11.0](https://github.com/corwinm/arashi/compare/v1.10.1...v1.11.0) (2026-04-19)

### Features

- add editor-scoped create defaults ([#57](https://github.com/corwinm/arashi/issues/57)) ([83ab2c8](https://github.com/corwinm/arashi/commit/83ab2c8024fed36b1c668c8bcd5b009a56da63b6))

### Bug Fixes

- **status:** inline missing remote branch warnings ([#56](https://github.com/corwinm/arashi/issues/56)) ([a41c21d](https://github.com/corwinm/arashi/commit/a41c21d4696c64b414d8d9447a76c6dc2942acfd))
- **status:** show default-branch drift in status output ([#58](https://github.com/corwinm/arashi/issues/58)) ([9d154fc](https://github.com/corwinm/arashi/commit/9d154fcf6279b2499bff4d391f278efca6104806))

## [1.10.1](https://github.com/corwinm/arashi/compare/v1.10.0...v1.10.1) (2026-04-07)

### Bug Fixes

- **status:** refresh remote tracking before reporting branch state ([#138](https://github.com/corwinm/arashi/issues/138)) ([#53](https://github.com/corwinm/arashi/issues/53)) ([1dcbf6d](https://github.com/corwinm/arashi/commit/1dcbf6dfe8d08e11855667398ab9ba07c3fff770))
- surface linked child repo status in list output ([#54](https://github.com/corwinm/arashi/issues/54)) ([39bf320](https://github.com/corwinm/arashi/commit/39bf3209e86720ca65f195480c3a96d915d8faeb))

## [1.10.0](https://github.com/corwinm/arashi/compare/v1.9.0...v1.10.0) (2026-03-31)

### Features

- add shell-integrated switch cd flow ([#51](https://github.com/corwinm/arashi/issues/51)) ([75aadb1](https://github.com/corwinm/arashi/commit/75aadb178fc41207a0e6c1be01c957db392b3ac6))
- **init:** bootstrap repos from non-git directories ([#49](https://github.com/corwinm/arashi/issues/49)) ([a5ec11c](https://github.com/corwinm/arashi/commit/a5ec11cae023330d73d8fff1875b3c344e813a84))

### Bug Fixes

- add exact-path switch targeting ([#131](https://github.com/corwinm/arashi/issues/131)) ([f4a9be1](https://github.com/corwinm/arashi/commit/f4a9be1f0ef8ac97751505f2aae755d651ebb4fb))

## [1.9.0](https://github.com/corwinm/arashi/compare/v1.8.2...v1.9.0) (2026-03-30)

### Features

- add IDE-aware switch launch overrides ([#48](https://github.com/corwinm/arashi/issues/48)) ([57afa87](https://github.com/corwinm/arashi/commit/57afa878bb957e73690fef70d0bf6eb6068446f8))

## [1.8.2](https://github.com/corwinm/arashi/compare/v1.8.1...v1.8.2) (2026-02-24)

### Bug Fixes

- **init:** restore managed worktree gitignore updates ([#45](https://github.com/corwinm/arashi/issues/45)) ([3fd71a9](https://github.com/corwinm/arashi/commit/3fd71a94d5ee6786ead3a8b9cbac828bc0d507a7))

## [1.8.1](https://github.com/corwinm/arashi/compare/v1.8.0...v1.8.1) (2026-02-24)

### Bug Fixes

- **init:** stop auto-adding default worktrees ignore ([#43](https://github.com/corwinm/arashi/issues/43)) ([2acb282](https://github.com/corwinm/arashi/commit/2acb28282ba68392b600c31a61075ebc54232643))

## [1.8.0](https://github.com/corwinm/arashi/compare/v1.7.0...v1.8.0) (2026-02-23)

### Features

- add configurable create and switch defaults ([#41](https://github.com/corwinm/arashi/issues/41)) ([d65dfa4](https://github.com/corwinm/arashi/commit/d65dfa48a3cef851561ec439013d3507809eff24))
- add configurable worktree base location support ([#40](https://github.com/corwinm/arashi/issues/40)) ([a491d31](https://github.com/corwinm/arashi/commit/a491d31f5ce8e06d37fda485a54a14d36d9b38e7))
- add JSON Schema for Arashi config ([#39](https://github.com/corwinm/arashi/issues/39)) ([ca4dbae](https://github.com/corwinm/arashi/commit/ca4dbaee4e5a89f9d043305364d339a6bb59c112))
- **hooks:** expand remove hook scope and ordering ([#42](https://github.com/corwinm/arashi/issues/42)) ([74c710c](https://github.com/corwinm/arashi/commit/74c710c3b3e1f91e35084ae4f6f6c23338d4eb79))

## [1.7.0](https://github.com/corwinm/arashi/compare/v1.6.0...v1.7.0) (2026-02-19)

### Features

- add clone command and missing-repo recovery ([#38](https://github.com/corwinm/arashi/issues/38)) ([bcf2fa7](https://github.com/corwinm/arashi/commit/bcf2fa7a14a51450c4f095e8d1fe2df03ab71a0a))
- add pre/post remove lifecycle hooks ([#37](https://github.com/corwinm/arashi/issues/37)) ([56d5962](https://github.com/corwinm/arashi/commit/56d5962022892407f4ef8235ff4a68d1ebd0bf7d))

### Bug Fixes

- streamline installer loading animation ([226715b](https://github.com/corwinm/arashi/commit/226715bb71a2876733ac07dc25d73bab31f148d9))

## [1.6.0](https://github.com/corwinm/arashi/compare/v1.5.1...v1.6.0) (2026-02-17)

### Features

- add switch command for faster worktree navigation ([#36](https://github.com/corwinm/arashi/issues/36)) ([f410bb5](https://github.com/corwinm/arashi/commit/f410bb5b7e0e34b4116243560f77d84d9b341dc9))

### Bug Fixes

- Ensure binary is available if postinstall is blocked or fails ([8194a80](https://github.com/corwinm/arashi/commit/8194a80445a950e45a3d8f1db1d638bed55fa796))
- run create hooks from canonical workspace context ([#35](https://github.com/corwinm/arashi/issues/35)) ([2975e8d](https://github.com/corwinm/arashi/commit/2975e8dacc8b62c64d25587fac919e80a26ae598))

## [1.5.1](https://github.com/corwinm/arashi/compare/v1.5.0...v1.5.1) (2026-02-15)

### Bug Fixes

- Fix bugs in install script output ([#33](https://github.com/corwinm/arashi/issues/33)) ([4bef325](https://github.com/corwinm/arashi/commit/4bef32585eeb034cda36ec4fb7463d8b96018b53))
- improve Windows CLI launch wrapper ([#34](https://github.com/corwinm/arashi/issues/34)) ([be21ccc](https://github.com/corwinm/arashi/commit/be21ccc83e12f5c3e6aea37eb629ded36d76156a))

## [1.5.0](https://github.com/corwinm/arashi/compare/v1.4.0...v1.5.0) (2026-02-12)

### Features

- add curl installer with checksum-based release integrity ([#32](https://github.com/corwinm/arashi/issues/32)) ([94322f0](https://github.com/corwinm/arashi/commit/94322f06ce8063811c5cedfab35a438a7f71036e))
- add unified logo assets and CLI help banner variants ([#31](https://github.com/corwinm/arashi/issues/31)) ([2c84553](https://github.com/corwinm/arashi/commit/2c845534dcd19460e66b0cadfd4f4718a23c802c))

## [1.4.0](https://github.com/corwinm/arashi/compare/v1.3.0...v1.4.0) (2026-02-11)

### Features

- **setup:** add workspace setup orchestration command ([#24](https://github.com/corwinm/arashi/issues/24)) ([ddea8c4](https://github.com/corwinm/arashi/commit/ddea8c443bfa8779ce11139a5017ac4c089e262d))

### Bug Fixes

- support create command from bare repositories ([#26](https://github.com/corwinm/arashi/issues/26)) ([62c2e1d](https://github.com/corwinm/arashi/commit/62c2e1d85184cfe04a195f897585efdd5227b293))

## [1.3.0](https://github.com/corwinm/arashi/compare/v1.2.0...v1.3.0) (2026-02-09)

### Features

- add pull command ([#20](https://github.com/corwinm/arashi/issues/20)) ([a2b4df1](https://github.com/corwinm/arashi/commit/a2b4df16f63e5265229a64f747b3c60f4a338205))
- **hooks:** repo-specific create hooks ([#22](https://github.com/corwinm/arashi/issues/22)) ([74d33dd](https://github.com/corwinm/arashi/commit/74d33dd17eb25d47744706245a9c79cac50d30d6))
- **sync:** add branch alignment workflow ([#21](https://github.com/corwinm/arashi/issues/21)) ([c2c758b](https://github.com/corwinm/arashi/commit/c2c758b4339c3f9c29fc6dd9cb30451a8c77d8ae))

### Bug Fixes

- **create:** honor dry-run plan output ([#23](https://github.com/corwinm/arashi/issues/23)) ([c9a0a97](https://github.com/corwinm/arashi/commit/c9a0a9721d79f51f287a5062aae02b8cbe1d1cef))
- **pull:** handle repos without upstream ([404a759](https://github.com/corwinm/arashi/commit/404a7591baa43d610bca93b04cda0af27e59dc1b))

## [1.2.0](https://github.com/corwinm/arashi/compare/v1.1.3...v1.2.0) (2026-02-08)

### Features

- **remove:** add remove command workflow ([#17](https://github.com/corwinm/arashi/issues/17)) ([a32b5e4](https://github.com/corwinm/arashi/commit/a32b5e4e90bcb4254684ad145c2fd95c547d87aa))
- **status:** implement status command with workspace discovery ([#15](https://github.com/corwinm/arashi/issues/15)) ([3af1162](https://github.com/corwinm/arashi/commit/3af1162372b3cd0f28bc8e9d00c3cfb7a3bd15ce))

### Bug Fixes

- improve prompt handling and vim navigation ([#18](https://github.com/corwinm/arashi/issues/18)) ([940a636](https://github.com/corwinm/arashi/commit/940a6369d45c50066f3417213d490a1bf94d7c5e))
- isBareRepo now correctly detects worktrees of bare repositories ([#16](https://github.com/corwinm/arashi/issues/16)) ([6eb14e3](https://github.com/corwinm/arashi/commit/6eb14e3d114e88808893446a13020944a7a8fbb8))
- **remove:** align selection with worktree hierarchy ([#19](https://github.com/corwinm/arashi/issues/19)) ([02bbb32](https://github.com/corwinm/arashi/commit/02bbb327336973d1bd8e0bcedcc69b7cd266a00b))

## [1.1.3](https://github.com/corwinm/arashi/compare/v1.1.2...v1.1.3) (2026-02-07)

### Bug Fixes

- simplify release workflow and build binaries after version bump ([fb4cb26](https://github.com/corwinm/arashi/commit/fb4cb26faae144a5dd77a68794a465be04848cda))

## [1.1.2](https://github.com/corwinm/arashi/compare/v1.1.1...v1.1.2) (2026-02-07)

### Bug Fixes

- rebuild binaries after version bump to ensure correct version is embedded ([8cdcdf6](https://github.com/corwinm/arashi/commit/8cdcdf6fdab84557824988526a8e80fe1f9baf78))
- use temporary config file replacement for semantic-release ([12804b7](https://github.com/corwinm/arashi/commit/12804b7a1224666245de566d003568a77d427324))

## [1.1.1](https://github.com/corwinm/arashi/compare/v1.1.0...v1.1.1) (2026-02-07)

### Bug Fixes

- use package.json version instead of hardcoded value in CLI ([e66b6f5](https://github.com/corwinm/arashi/commit/e66b6f50513a8bf66b45ebbcabcda2bab176df91))

## [1.1.0](https://github.com/corwinm/arashi/compare/v1.0.0...v1.1.0) (2026-02-07)

### Features

- implement postinstall script to download binaries from GitHub releases ([c169732](https://github.com/corwinm/arashi/commit/c1697325f06185bd4006e0003691142db61319bf))
- skip binary download in development environment ([136b391](https://github.com/corwinm/arashi/commit/136b391a973b78bd4fb56e0bb4e65e13bb2b3498))

### Code Refactoring

- move all dependencies to devDependencies ([6a813ef](https://github.com/corwinm/arashi/commit/6a813eff22da11495dfa5781bf9bf5333663216e))

## 1.0.0 (2026-02-07)

### Features

- Add GitHub Actions release workflow with semantic versioning ([#14](https://github.com/corwinm/arashi/issues/14)) ([bc3bde6](https://github.com/corwinm/arashi/commit/bc3bde67ca3a55560d3f37ac7bd953887efe9d7d))
- **ci:** Add GitHub Actions CI workflow ([#8](https://github.com/corwinm/arashi/issues/8)) ([b7b1e78](https://github.com/corwinm/arashi/commit/b7b1e78c2f3b1a8fa3af58a79824497c70d81ed3)), closes [#35](https://github.com/corwinm/arashi/issues/35)
- **config:** implement configuration management module ([#2](https://github.com/corwinm/arashi/issues/2)) ([4639d92](https://github.com/corwinm/arashi/commit/4639d9239db7df184b324a656cf353467ee17667))
- Fix nested worktree paths for child repositories (User Story 1) [#55](https://github.com/corwinm/arashi/issues/55) ([#10](https://github.com/corwinm/arashi/issues/10)) ([92046de](https://github.com/corwinm/arashi/commit/92046de00b3917de7159de4e8a00b4511ab85908))
- implement add command ([#13](https://github.com/corwinm/arashi/issues/13)) ([a8ebcab](https://github.com/corwinm/arashi/commit/a8ebcab4ac56a8e9c2bb7609216f04d199dae5e5))
- Implement Git Utility Library (Phase 1-3) ([#1](https://github.com/corwinm/arashi/issues/1)) ([0e88f1d](https://github.com/corwinm/arashi/commit/0e88f1da6cc0c083fc6eb85d7a9a3c853bbd09bf))
- Implement init command (Issue [#9](https://github.com/corwinm/arashi/issues/9)) ([#9](https://github.com/corwinm/arashi/issues/9)) ([73df820](https://github.com/corwinm/arashi/commit/73df820293b27d0ab096c709bd9ba910d9c437bb))
- implement lifecycle hook system (MVP) ([#4](https://github.com/corwinm/arashi/issues/4)) ([c780688](https://github.com/corwinm/arashi/commit/c780688b510b2bd9f56ec9e21a9d3affff8f9945)), closes [arashi-arashi/utilities#19](https://github.com/arashi-arashi/utilities/issues/19)
- Implement list command with context-aware worktree listing ([#11](https://github.com/corwinm/arashi/issues/11)) ([558d593](https://github.com/corwinm/arashi/commit/558d59349e300eea40ec6048116598cab27ad58d))
- implement repository management system (Issue [#22](https://github.com/corwinm/arashi/issues/22)) ([#5](https://github.com/corwinm/arashi/issues/5)) ([5a68032](https://github.com/corwinm/arashi/commit/5a680327a85f7bd258e64ba41ffb5bb3c28d4d70)), closes [arashi-arashi/utilities#19](https://github.com/arashi-arashi/utilities/issues/19)
- implement rollback mechanism (MVP) ([#6](https://github.com/corwinm/arashi/issues/6)) ([2290a53](https://github.com/corwinm/arashi/commit/2290a532551b60c23a5922da9b56b50b853b6202))
- Implement Utility Libraries (Filesystem, Logger, Prompts) ([#3](https://github.com/corwinm/arashi/issues/3)) ([5854680](https://github.com/corwinm/arashi/commit/58546804c975d15fd0d2e458def67b6c6d0f08bb))
- implement worktree orchestration with interactive features ([#7](https://github.com/corwinm/arashi/issues/7)) ([061f220](https://github.com/corwinm/arashi/commit/061f220b41e2f29e99636a6b0ba7de6e0af7a92b)), closes [#23](https://github.com/corwinm/arashi/issues/23)

### Bug Fixes

- add missing conventional-changelog-conventionalcommits dependency for semantic-release ([b5b5683](https://github.com/corwinm/arashi/commit/b5b5683acce37b1c6b32f864d2c4198d383ab4e8))
- Enable fzf piping compatibility with shell wrapper ([#12](https://github.com/corwinm/arashi/issues/12)) ([50e0b19](https://github.com/corwinm/arashi/commit/50e0b193785b98a6f9c58120349103a8fde27775))
- update repository URLs from placeholder to corwinm/arashi ([36ef23e](https://github.com/corwinm/arashi/commit/36ef23eab1b5657d652eafa6c54ef3933d34c1cc))

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

<!-- Releases will be automatically added here by semantic-release -->
