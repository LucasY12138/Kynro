# Homebrew formula template for post-npm-beta evaluation (Phase 5.1)
class Kynro < Formula
  desc "Universal Multi-Agent CLI with switchable native coding agents"
  homepage "https://github.com/kynro-dev/kynro"
  url "https://registry.npmjs.org/kynro/-/kynro-0.1.0-beta.0.tgz"
  sha256 "REPLACE_WITH_PUBLISHED_TARBALL_SHA256"
  license "MIT"

  depends_on "node"
  depends_on "git"

  def install
    system "npm", "install", *std_npm_args(ignore_scripts: true)
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    output = shell_output("#{bin}/kynro help")
    assert_match "Kynro Commands", output
  end
end
