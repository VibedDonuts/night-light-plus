#!/usr/bin/env bash
set -euo pipefail

UUID="night-light-plus@atomicdonuts"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd -P)"
APPLETS_DIR="${HOME}/.local/share/cinnamon/applets"
LOCALE_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/locale"
TARGET_DIR="${APPLETS_DIR}/${UUID}"

MODE="symlink"
DO_FORCE=0
DO_RELOAD=0

usage() {
    cat <<EOF
Usage: $(basename "$0") [OPTIONS]

Install, reload, or remove the Cinnamon applet '${UUID}'.
This script ONLY manages '${TARGET_DIR}' and its compiled translation
files under '${LOCALE_DIR}/*/LC_MESSAGES/${UUID}.mo'. It never modifies
'org.cinnamon enabled-applets' or any other applet.

Options:
  (default)     Install via symbolic link to this directory
  --copy        Install by copying files instead of symlinking
  --uninstall   Remove '${TARGET_DIR}' and compiled translations
  --reload      Reload '${UUID}' in the running Cinnamon session (via gdbus)
  --force       Allow replacing an existing non-symlink directory
  -h, --help    Show this help message
EOF
}

compile_locales() {
    if ! command -v msgfmt >/dev/null 2>&1; then
        echo "Note: msgfmt not found, skipping translation compilation."
        return 0
    fi
    local po_dir="${SCRIPT_DIR}/po"
    if [[ ! -d "${po_dir}" ]]; then
        return 0
    fi
    local compiled=0
    for po_file in "${po_dir}"/*.po; do
        [[ -f "${po_file}" ]] || continue
        local lang
        lang="$(basename -- "${po_file}" .po)"
        local out_dir="${LOCALE_DIR}/${lang}/LC_MESSAGES"
        mkdir -p -- "${out_dir}"
        msgfmt "${po_file}" -o "${out_dir}/${UUID}.mo"
        compiled=$((compiled + 1))
    done
    if [[ "${compiled}" -gt 0 ]]; then
        echo "Compiled ${compiled} translation file(s) into ${LOCALE_DIR}."
    fi
}

remove_locales() {
    if [[ ! -d "${LOCALE_DIR}" ]]; then
        return 0
    fi
    for mo_file in "${LOCALE_DIR}"/*/LC_MESSAGES/"${UUID}.mo"; do
        [[ -f "${mo_file}" || -L "${mo_file}" ]] || continue
        rm -- "${mo_file}"
        echo "Removed translation: ${mo_file}"
    done
}

reload_xlet() {
    if ! command -v gdbus >/dev/null 2>&1; then
        echo "Error: gdbus not found." >&2
        exit 1
    fi
    echo "Reloading ${UUID}..."
    gdbus call --session \
        --dest org.Cinnamon \
        --object-path /org/Cinnamon \
        --method org.Cinnamon.ReloadXlet "${UUID}" "APPLET"
}

verify_target_scope() {
    local expected_dir="${APPLETS_DIR}/${UUID}"
    if [[ "${TARGET_DIR}" != "${expected_dir}" ]]; then
        echo "Refusing to operate outside expected target '${expected_dir}'." >&2
        exit 1
    fi
    if [[ -d "${APPLETS_DIR}" ]]; then
        local expected_parent
        expected_parent="$(cd -- "${APPLETS_DIR}" && pwd -P)"
        local target_parent
        target_parent="$(cd -- "$(dirname -- "${TARGET_DIR}")" && pwd -P)"
        if [[ "${target_parent}" != "${expected_parent}" ]] || [[ "$(basename -- "${TARGET_DIR}")" != "${UUID}" ]]; then
            echo "Refusing to operate outside expected target '${expected_parent}/${UUID}'." >&2
            exit 1
        fi
    fi
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --copy)
            MODE="copy"
            shift
            ;;
        --uninstall)
            MODE="uninstall"
            shift
            ;;
        --reload)
            DO_RELOAD=1
            shift
            ;;
        --force)
            DO_FORCE=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            usage >&2
            exit 1
            ;;
    esac
done

if [[ "${MODE}" == "uninstall" ]]; then
    verify_target_scope
    remove_locales
    if [[ ! -e "${TARGET_DIR}" && ! -L "${TARGET_DIR}" ]]; then
        echo "Nothing to remove: '${TARGET_DIR}' does not exist."
        exit 0
    fi
    if [[ -L "${TARGET_DIR}" ]]; then
        rm -- "${TARGET_DIR}"
        echo "Removed symlink: ${TARGET_DIR}"
    elif [[ -d "${TARGET_DIR}" ]]; then
        rm -rf -- "${TARGET_DIR}"
        echo "Removed directory: ${TARGET_DIR}"
    else
        echo "Refusing to remove unexpected file: ${TARGET_DIR}" >&2
        exit 1
    fi
    exit 0
fi

# Standalone reload if user only passed --reload and target already exists
if [[ "${DO_RELOAD}" -eq 1 && "${MODE}" == "symlink" && "${DO_FORCE}" -eq 0 && -e "${TARGET_DIR}" ]]; then
    compile_locales
    reload_xlet
    exit 0
fi

verify_target_scope
mkdir -p -- "${APPLETS_DIR}"

if [[ -L "${TARGET_DIR}" ]]; then
    rm -- "${TARGET_DIR}"
elif [[ -e "${TARGET_DIR}" ]]; then
    if [[ "${DO_FORCE}" -ne 1 ]]; then
        echo "Error: '${TARGET_DIR}' already exists and is not a symlink." >&2
        echo "Re-run with --force to replace it." >&2
        exit 1
    fi
    rm -rf -- "${TARGET_DIR}"
fi

if [[ "${MODE}" == "copy" ]]; then
    mkdir -p -- "${TARGET_DIR}"
    cp -a -- \
        "${SCRIPT_DIR}/metadata.json" \
        "${SCRIPT_DIR}/settings-schema.json" \
        "${SCRIPT_DIR}/stylesheet.css" \
        "${SCRIPT_DIR}/solarEngine.js" \
        "${SCRIPT_DIR}/gammaController.js" \
        "${SCRIPT_DIR}/backlightController.js" \
        "${SCRIPT_DIR}/systemMonitor.js" \
        "${SCRIPT_DIR}/eyeBreakController.js" \
        "${SCRIPT_DIR}/hookRunner.js" \
        "${SCRIPT_DIR}/locationService.js" \
        "${SCRIPT_DIR}/lightbulbWidgets.js" \
        "${SCRIPT_DIR}/applet.js" \
        "${SCRIPT_DIR}/README.md" \
        "${SCRIPT_DIR}/po" \
        "${TARGET_DIR}/"
    echo "Copied applet files to: ${TARGET_DIR}"
else
    ln -s -- "${SCRIPT_DIR}" "${TARGET_DIR}"
    echo "Symlinked ${TARGET_DIR} -> ${SCRIPT_DIR}"
fi

compile_locales

if [[ "${DO_RELOAD}" -eq 1 ]]; then
    reload_xlet
fi
