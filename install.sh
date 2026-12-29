#!/bin/zsh
# Build Dialogue Recognition.app from this folder and put it in Applications.
#   ./install.sh               build and install; run it again after changing the code
#   ./install.sh --build-only  leave the app in build/ without installing it
set -eu
cd "${0:A:h}"
name="Dialogue Recognition"
library="$HOME/Library/Application Support/$name"
python=build/python/bin/python3
say() { print -P "%B==> $1%b"; }
stop() { print -u2 "\n$1"; exit 1; }

[[ $(uname -sm) == "Darwin arm64" ]] || stop "This app needs a Mac with Apple silicon."
(( ${$(sw_vers -productVersion)%%.*} >= 14 )) || stop "This app needs macOS 14 or later."
xcrun --find swiftc >/dev/null 2>&1 || stop "Install Apple's command line tools first, then run this again:\n  xcode-select --install"
path+=(/opt/homebrew/bin /usr/local/bin)
missing=(); for tool in uv ffmpeg; do (( $+commands[$tool] )) || missing+=$tool; done
(( ! $#missing )) || stop "Install these first with Homebrew (https://brew.sh), then run this again:\n  brew install $missing"

# A private copy of Python with the exact packages, rebuilt only when the list changes.
stamp=$(cat requirements.txt install.sh | shasum | cut -c1-40)
if [[ $(cat build/python/.stamp 2>/dev/null) != $stamp ]]; then
  say "Preparing Python and packages"
  rm -rf build/python; mkdir -p build
  uv python install -q 3.12
  source=$(uv python find --managed-python --no-project 3.12)
  cp -Rc "${source:A:h:h}" build/python 2>/dev/null || { rm -rf build/python; cp -R "${source:A:h:h}" build/python; }
  uv pip install -q --python $python --break-system-packages --link-mode copy --compile-bytecode -r requirements.txt
  # Launch scripts hold absolute paths and are not used.
  find build/python/bin ! -type d ! -name python ! -name python3 ! -name python3.12 -delete
  print $stamp > build/python/.stamp
fi

say "Checking the code"
PYTHONPATH=. $python -B -m unittest discover -s tests 2>build/tests.log || { cat build/tests.log; stop "The tests failed, so nothing was installed."; }

while read -r folder repo revision; do
  [[ $folder == \#* || -z $folder ]] && continue
  target="$library/models/$folder"
  [[ $(cat "$target/.revision" 2>/dev/null) == $revision ]] && continue
  say "Downloading model $folder (several GB in total, first time only)"
  $python -B -c 'import sys; from huggingface_hub import snapshot_download as get; get(sys.argv[1], revision=sys.argv[2], local_dir=sys.argv[3])' $repo $revision "$target"
  print $revision > "$target/.revision"
done < models.txt

say "Building the app"
app="build/$name.app"
rm -rf $app build/icon.iconset; mkdir -p $app/Contents/{MacOS,Resources} build/icon.iconset
swiftc -target arm64-apple-macosx14.0 -O -o $app/Contents/MacOS/transcriber macapp/main.swift macapp/record.swift
swiftc -target arm64-apple-macosx14.0 -o build/icon macapp/icon.swift
build/icon build/icon.iconset
iconutil -c icns -o $app/Contents/Resources/AppIcon.icns build/icon.iconset
cp macapp/Info.plist $app/Contents/Info.plist
cp -Rc build/python $app/Contents/Resources/python 2>/dev/null || cp -R build/python/ $app/Contents/Resources/python
rsync -a --exclude __pycache__ app $app/Contents/Resources/
cp macapp/dialogue $app/Contents/Resources/dialogue
$python -m compileall -q --invalidation-mode unchecked-hash $app/Contents/Resources/app
codesign --force --sign - $app
codesign --verify --strict $app
[[ ${1:-} == --build-only ]] && { say "Built $app"; exit 0; }

place=/Applications; [[ -w $place ]] || { place="$HOME/Applications"; mkdir -p "$place"; }
while pgrep -qf "^$place/$name.app/Contents/MacOS/"; do
  read -r "?Quit $name, then press Return to continue. "
done
rm -rf "$place/.$name.new"; ditto $app "$place/.$name.new"
rm -rf "$place/$name.app"; mv "$place/.$name.new" "$place/$name.app"
rm -rf $app   # One copy only, so Spotlight and Finder never open the wrong one.
# The "dialogue" command, in Homebrew's folder because it is already on the PATH.
link=${commands[brew]:-/opt/homebrew/bin/brew}; link=${link:h}/dialogue
if [[ -w ${link:h} && ( ! -e $link || -L $link && $(readlink $link) == *"/$name.app/"* ) ]]; then
  ln -sfh "$place/$name.app/Contents/Resources/dialogue" $link
  say "The command line tool is ready: dialogue --help"
fi
say "Installed. Open $name from Applications, Spotlight or Launchpad."
