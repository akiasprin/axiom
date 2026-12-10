export const build = "159.0-beta.47";
export const camoucatVersion = "0.5.11";
export const binaryName = "camoucat-bin";
export const releaseRepo = "daijro/camoucat";
export const artifacts = {
  arm64: {
    suffix: "lin.arm64",
    size: 1_305_573_208,
    sha256: "634f6943d4992cff6f92075cf3518b47535c9fa051d177619ac930ce95abe44d",
  },
  x64: {
    suffix: "lin.x86_64",
    size: 1_313_077_463,
    sha256: "f359e01ce62354b83a8a6f78c44eebd01ccb563a95186c1babe84260453a0940",
  },
};
export const supportedPlatform =
  process.platform === "linux" && Object.hasOwn(artifacts, process.arch);
