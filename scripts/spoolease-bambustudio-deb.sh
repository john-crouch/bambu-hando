#!/usr/bin/env bash
# ABOUTME: Builds the newest SpoolEase-BambuStudio release from source, packages it as a .deb under /opt and installs it.
# ABOUTME: Its desktop entry points the static OpenSSL at the system CA bundle (SSL_CERT_FILE), which the self-built binary can't find alone.

set -euo pipefail

REMOTE_DEFAULT="https://github.com/yanshay/SpoolEase-BambuStudio.git"
PKG_NAME="spoolease-bambu-studio"
APP_DIR="/opt/${PKG_NAME}"
CA_BUNDLE="/etc/ssl/certs/ca-certificates.crt"
TAG_PATTERN='^[0-9]+(\.[0-9]+)*-SpoolEase\.[0-9]+$'

usage() {
  cat <<EOF
Usage: $(basename "$0") [build] [options]
       $(basename "$0") latest-tag [--remote URL]
       $(basename "$0") package --package-dir DIR --tag TAG [--spoolease-resources DIR] [--out DIR]
       $(basename "$0") apt-stage --deb FILE

build (default): fetch the newest *-SpoolEase.N release tag, build it with the
repo's BuildLinux.sh, package build/package as a .deb and install it with apt.

Options for build:
  --tag TAG       build this release tag instead of the newest one
  --remote URL    git remote to build from (default: ${REMOTE_DEFAULT})
  --workdir DIR   checkout and build cache (default: \${XDG_CACHE_HOME:-~/.cache}/${PKG_NAME})
  --out DIR       where the .deb goes (default: <workdir>/debs)
  --skip-apt      don't install the build dependencies (BuildLinux.sh -u, needs sudo)
  --clean         rebuild BambuStudio and its dependencies from scratch
  --no-install    build the .deb only
  --force         build even when that version is already installed
EOF
}

die() {
  echo "error: $*" >&2
  exit 1
}

log() {
  echo "==> $*" >&2
}

# The newest release tag on the remote, by version (so .10 beats .2).
latest_tag() {
  local remote="$1" tag
  tag="$(git ls-remote --tags --refs "$remote" |
    sed 's|.*refs/tags/||' |
    grep -E "$TAG_PATTERN" |
    sort -V |
    tail -n 1 || true)"
  [[ -n "$tag" ]] || die "no SpoolEase release tags on $remote"
  printf '%s\n' "$tag"
}

# 2.9.1.70-SpoolEase.2 -> 2.9.1.70+spoolease.2 (a hyphen would read as a Debian revision).
deb_version() {
  [[ "$1" =~ $TAG_PATTERN ]] || die "not a SpoolEase release tag: $1"
  printf '%s\n' "${1/-SpoolEase./+spoolease.}"
}

desktop_entry() {
  cat <<EOF
[Desktop Entry]
Name=Bambu Studio (SpoolEase)
GenericName=3D Printing Software
Comment=BambuStudio with SpoolEase integration
Icon=${PKG_NAME}
Exec=env SSL_CERT_FILE=${CA_BUNDLE} ${APP_DIR}/bambu-studio %U
Terminal=false
Type=Application
MimeType=model/stl;model/3mf;application/vnd.ms-3mfdocument;application/prs.wavefront-obj;application/x-amf;x-scheme-handler/bambustudio;model/step;
Categories=Graphics;3DGraphics;Engineering;
Keywords=3D;Printing;Slicer;slice;3D;printer;convert;gcode;stl;obj;amf;SLA;SpoolEase
StartupNotify=false
StartupWMClass=BambuStudio
EOF
}

# Shared-library dependencies of the ELF files under the staged app, as a Depends value.
shlib_depends() {
  local stage="$1" scratch file
  local -a elfs=()
  while IFS= read -r -d '' file; do
    [[ "$(head -c 4 "$file" | od -An -c | tr -d ' ')" == '177ELF' ]] && elfs+=(-e"$file")
  done < <(find "$stage${APP_DIR}/bin" -type f -print0)
  ((${#elfs[@]})) || return 0
  scratch="$(mktemp -d)"
  mkdir "$scratch/debian"
  printf 'Source: %s\n\nPackage: %s\nArchitecture: any\n' "$PKG_NAME" "$PKG_NAME" >"$scratch/debian/control"
  (cd "$scratch" && dpkg-shlibdeps -O --ignore-missing-info -l"$stage${APP_DIR}/bin" "${elfs[@]}" 2>/dev/null) |
    sed -n 's/^shlibs:Depends=//p'
  rm -rf "$scratch"
}

# Packages a built tree (BuildLinux.sh's build/package) into a .deb; prints the .deb's path.
# se_resources is src/spoolease/resources: CMake installs it into resources/, BuildLinuxImage.sh doesn't copy it.
package_deb() {
  local package_dir="$1" tag="$2" out="$3" se_resources="${4:-}" version arch stage depends deb images
  [[ -x "$package_dir/bin/bambu-studio" ]] || die "no built bambu-studio in $package_dir/bin"
  version="$(deb_version "$tag")"
  arch="$(dpkg --print-architecture)"
  stage="$(mktemp -d)"
  trap 'rm -rf "$stage"; trap - RETURN' RETURN

  log "Staging ${PKG_NAME} ${version}"
  mkdir -p "$stage${APP_DIR}" "$stage/usr/bin" "$stage/usr/share/applications" \
    "$stage/usr/share/icons/hicolor/scalable/apps" "$stage/usr/share/icons/hicolor/128x128/apps" "$stage/DEBIAN"
  cp -a "$package_dir/." "$stage${APP_DIR}/"
  if [[ -n "$se_resources" ]]; then
    [[ -d "$se_resources" ]] || die "no SpoolEase resources folder: $se_resources"
    cp -a "$se_resources/." "$stage${APP_DIR}/resources/"
  fi
  ln -s "${APP_DIR}/bambu-studio" "$stage/usr/bin/${PKG_NAME}"
  images="$package_dir/resources/images"
  [[ -f "$images/BambuStudio.svg" ]] &&
    cp "$images/BambuStudio.svg" "$stage/usr/share/icons/hicolor/scalable/apps/${PKG_NAME}.svg"
  [[ -f "$images/BambuStudio_128px.png" ]] &&
    cp "$images/BambuStudio_128px.png" "$stage/usr/share/icons/hicolor/128x128/apps/${PKG_NAME}.png"
  desktop_entry >"$stage/usr/share/applications/${PKG_NAME}.desktop"

  # Everything is root's once installed: give everyone read, and execute wherever the owner has it
  # (upstream's launcher is only `chmod ug+x`, and mktemp's folder is 0700).
  chmod -R u+rwX,go+rX,go-w "$stage"
  find "$stage" -type f -perm -u+x -exec chmod go+x {} +

  depends="$(shlib_depends "$stage")"
  {
    echo "Package: ${PKG_NAME}"
    echo "Version: ${version}"
    echo "Architecture: ${arch}"
    echo "Maintainer: Local build <root@localhost>"
    echo "Installed-Size: $(du -sk --exclude=DEBIAN "$stage" | cut -f1)"
    [[ -n "$depends" ]] && echo "Depends: ${depends}"
    echo "Section: graphics"
    echo "Priority: optional"
    echo "Homepage: https://github.com/yanshay/SpoolEase-BambuStudio"
    echo "Description: BambuStudio with SpoolEase integration (built from ${tag})"
    echo " Local build of the ${tag} release of SpoolEase-BambuStudio, installed"
    echo " under ${APP_DIR}. The desktop entry sets SSL_CERT_FILE to the system"
    echo " CA bundle, which the statically linked OpenSSL can't locate on its own."
  } >"$stage/DEBIAN/control"

  mkdir -p "$out"
  deb="$(cd "$out" && pwd)/${PKG_NAME}_${version}_${arch}.deb"
  log "Writing $deb"
  dpkg-deb --root-owner-group -Zzstd --build "$stage" "$deb" >/dev/null
  printf '%s\n' "$deb"
}

# A copy of the .deb in its own folder under /tmp, readable by apt's _apt user (~/.cache is private,
# so apt would fetch it unsandboxed as root); prints the copy's path. The caller removes the folder.
apt_stage() {
  local deb="$1" dir
  [[ -f "$deb" ]] || die "no such .deb: $deb"
  dir="$(mktemp -d /tmp/${PKG_NAME}-deb.XXXXXX)"
  chmod 755 "$dir"
  install -m 644 "$deb" "$dir/"
  printf '%s\n' "$dir/$(basename "$deb")"
}

# Puts the tag's tree into the cached checkout, keeping ignored build output (deps/build, build/) between runs.
checkout_tag() {
  local remote="$1" tag="$2" src="$3"
  if [[ ! -d "$src/.git" ]]; then
    log "Cloning $tag into $src"
    git clone --quiet --depth 1 --branch "$tag" "$remote" "$src"
    return
  fi
  git -C "$src" remote set-url origin "$remote"
  # Already there: leave the tree alone, since a fresh checkout resets version.inc and recompiles.
  if [[ "$(git -C "$src" rev-parse HEAD)" == "$(git -C "$src" rev-parse --verify --quiet "refs/tags/$tag^{commit}")" ]]; then
    log "$src is already at $tag"
    return
  fi
  log "Fetching $tag into $src"
  git -C "$src" fetch --quiet --depth 1 origin tag "$tag"
  git -C "$src" checkout --quiet --force --detach "refs/tags/$tag"
  git -C "$src" clean --quiet -fd
}

build() {
  local tag="" remote="$REMOTE_DEFAULT" workdir="${XDG_CACHE_HOME:-$HOME/.cache}/${PKG_NAME}" out=""
  local skip_apt="" clean="" install=1 force="" version installed src deb staged deps_tree deps_stamp build_flags
  while (($#)); do
    case "$1" in
    --tag) tag="${2:?--tag needs a value}"; shift 2 ;;
    --remote) remote="${2:?--remote needs a value}"; shift 2 ;;
    --workdir) workdir="${2:?--workdir needs a value}"; shift 2 ;;
    --out) out="${2:?--out needs a value}"; shift 2 ;;
    --skip-apt) skip_apt=1; shift ;;
    --clean) clean=1; shift ;;
    --no-install) install=""; shift ;;
    --force) force=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
    esac
  done
  [[ -n "$tag" ]] || tag="$(latest_tag "$remote")"
  version="$(deb_version "$tag")"
  out="${out:-$workdir/debs}"
  log "Release: $tag (package version $version)"

  installed="$(dpkg-query -W -f='${Status} ${Version}' "$PKG_NAME" 2>/dev/null || true)"
  if [[ -z "$force" && -n "$install" && "$installed" == "install ok installed $version" ]]; then
    log "${PKG_NAME} ${version} is already installed (--force rebuilds it)"
    return 0
  fi

  mkdir -p "$workdir"
  workdir="$(cd "$workdir" && pwd)"
  src="$workdir/src"
  checkout_tag "$remote" "$tag" "$src"
  # Building deps (-d) reruns every dependency's update and install steps: only do it when deps/ changed.
  # BambuStudio itself recompiles on every run anyway, since its configure stamps a compile time into a header.
  deps_tree="$(git -C "$src" rev-parse HEAD:deps)"
  deps_stamp="$workdir/deps.stamp"
  build_flags="-s"
  if [[ -n "$clean" || ! -f "$deps_stamp" || "$(cat "$deps_stamp")" != "$deps_tree" ]]; then
    build_flags="-ds"
  fi
  (
    cd "$src"
    if [[ -z "$skip_apt" ]]; then
      log "Installing build dependencies (sudo apt)"
      ./BuildLinux.sh -u
    fi
    if [[ "$build_flags" == "-ds" ]]; then
      log "Building dependencies and BambuStudio (the first build takes a while)"
    else
      log "Building BambuStudio (dependencies unchanged since the last build)"
    fi
    ./BuildLinux.sh "${build_flags}${clean:+c}"
    printf '%s\n' "$deps_tree" >"$deps_stamp"
    # BuildLinux.sh assembles build/package only on its way to an AppImage (-i); run that step alone.
    log "Assembling build/package"
    cd build
    bash src/BuildLinuxImage.sh
  )

  deb="$(package_deb "$src/build/package" "$tag" "$out" "$src/src/spoolease/resources")"
  if [[ -n "$install" ]]; then
    staged="$(apt_stage "$deb")"
    log "Installing $deb (sudo apt)"
    sudo apt-get install -y --reinstall "$staged" || {
      rm -rf "$(dirname "$staged")"
      die "apt-get install failed"
    }
    rm -rf "$(dirname "$staged")"
    log "Installed: launch \"Bambu Studio (SpoolEase)\" from the menu, or run: SSL_CERT_FILE=${CA_BUNDLE} ${PKG_NAME}"
  else
    log "Built $deb"
  fi
}

main() {
  local command="build"
  if (($#)) && [[ "$1" != -* ]]; then
    command="$1"
    shift
  fi
  case "$command" in
  build) build "$@" ;;
  latest-tag)
    local remote="$REMOTE_DEFAULT"
    [[ "${1:-}" == "--remote" ]] && remote="${2:?--remote needs a value}"
    latest_tag "$remote"
    ;;
  package)
    local package_dir="" tag="" out="." se_resources=""
    while (($#)); do
      case "$1" in
      --package-dir) package_dir="${2:?}"; shift 2 ;;
      --spoolease-resources) se_resources="${2:?}"; shift 2 ;;
      --tag) tag="${2:?}"; shift 2 ;;
      --out) out="${2:?}"; shift 2 ;;
      *) die "unknown option: $1 (see --help)" ;;
      esac
    done
    [[ -n "$package_dir" && -n "$tag" ]] || die "package needs --package-dir and --tag"
    package_deb "$package_dir" "$tag" "$out" "$se_resources"
    ;;
  apt-stage)
    [[ "${1:-}" == "--deb" ]] || die "apt-stage needs --deb FILE"
    apt_stage "${2:?--deb needs a value}"
    ;;
  -h | --help | help) usage ;;
  *) die "unknown command: $command (see --help)" ;;
  esac
}

main "$@"
