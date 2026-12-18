// SPDX-License-Identifier: MPL-2.0
/** Direct source conversion: 鸿宝书 设置与Agent面.dc.html. Baseline SHA-256: 35e479b449d896416ed2ee3d076a0d2d402246fac1040baf89ea5179603b2e2c. */
import { SearchField } from '@/components/ui/SearchField'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { Check } from 'lucide-react'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider';
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus';
import { Fragment, memo, useEffect, useRef, useState, type CSSProperties } from 'react';
import type * as React from 'react';
import './ConfigurationTemplate.css';
export type ConfigurationTemplateValues = {
  "v"?: {
    "isFormView"?: boolean;
    "formTopbarLabel"?: string | number;
    "formTopbarActions"?: React.ReactNode;
    "isAgent"?: boolean;
    "scopeMenuOpen"?: boolean | string | number | boolean;
    "closeScopeMenu"?: () => void;
    "toggleScopeMenu"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "scopeLabel"?: React.ReactNode;
    "agTabName"?: React.ReactNode;
    "scopeOptions"?: readonly {
      "on"?: boolean | string | number | boolean;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "color"?: string | number;
      "name"?: React.ReactNode;
      "divider"?: boolean;
    }[];
    "isSettings"?: boolean;
    "setTitle"?: React.ReactNode;
    "toggleSetMenu"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "setMenuBg"?: string | number;
    "setMenuOpen"?: boolean;
    "closeSetMenu"?: () => void;
    "askResetPage"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "setResetLabel"?: React.ReactNode;
    "cfgSimulate"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "cfgSimLabel"?: React.ReactNode;
    "setSearching"?: boolean;
    "setResults"?: readonly {
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "name"?: React.ReactNode;
      "cat"?: React.ReactNode;
    }[];
    "setNoResult"?: boolean;
    "setShowBody"?: boolean;
    "formBodyMax"?: string | number;
    "cfgDirty"?: boolean;
    "cfgDirtyText"?: React.ReactNode;
    "cfgReload"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "cfgOverwrite"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    /** 页面标题下的一句说明（母版 U 轮加的位置；母版脚本本身也没喂）。 */
    "setHasSub"?: boolean;
    "setSub"?: React.ReactNode;
    "setBlocks"?: readonly {
      "settingKey"?: string;
      "content"?: React.ReactNode;
      "hasTitle"?: boolean;
      "title"?: React.ReactNode;
      "hasTitleMeta"?: boolean;
      "titleMeta"?: React.ReactNode;
      "hasTitleInh"?: boolean;
      "inhColor"?: string | number;
      "inhOvr"?: boolean;
      "inhText"?: React.ReactNode;
      "hasTitleAct"?: boolean;
      "titleActClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "titleAct"?: React.ReactNode;
      "hasCfgOut"?: boolean;
      "cfgClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "isInit"?: boolean;
      "initPct"?: React.ReactNode;
      "initBarPct"?: string;
      "initRows"?: readonly {
        "ariaLabel"?: string;
        "disabled"?: boolean;
        "font"?: string | number;
        "name"?: React.ReactNode;
        "tag"?: React.ReactNode;
        "tok"?: React.ReactNode;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "link"?: React.ReactNode;
      }[];
      "isPick"?: boolean;
      "picks"?: readonly {
        "minH"?: string | number;
        "pad"?: string | number;
        "on"?: boolean | string | number | boolean;
        "name"?: React.ReactNode;
        "lock"?: boolean | string | number;
        "tabi"?: string | number;
        "why"?: string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "cursor"?: string | number;
        "cBg"?: string | number;
        "cBd"?: string | number;
        "size"?: string | number;
        "color"?: string | number;
        "font"?: string | number;
        "meta"?: React.ReactNode;
      }[];
      "isCaps"?: boolean;
      "caps"?: readonly {
        "name"?: React.ReactNode;
        "c"?: string | number;
        "mark"?: React.ReactNode;
      }[];
      "isSegBar"?: boolean;
      "segs"?: readonly {
        "on"?: boolean | string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "weight"?: string | number;
        "color"?: string | number;
        "bg"?: string | number;
        "name"?: React.ReactNode;
        "aria"?: boolean | string | number;
        "tabi"?: string | number;
        "why"?: string | number;
      }[];
      "hasReadout"?: boolean;
      "readout"?: React.ReactNode;
      "hasSegCaption"?: boolean;
      "segCaption"?: React.ReactNode;
      "isSkillFilter"?: boolean;
      "filtQ"?: string | number;
      "filtQInput"?: (value: string) => void;
      "slotClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "slotOpen"?: boolean | string | number | boolean;
      "slotClose"?: () => void;
      "slotLabel"?: React.ReactNode;
      "slotOptions"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "optColor"?: string | number;
        "agent"?: boolean;
        "name"?: React.ReactNode;
        "tick"?: React.ReactNode;
      }[];
      "catClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "catOpen"?: boolean | string | number | boolean;
      "catClose"?: () => void;
      "catLabel"?: React.ReactNode;
      "catOptions"?: readonly {
        "isPick"?: boolean;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "optColor"?: string | number;
        "name"?: React.ReactNode;
        "tick"?: React.ReactNode;
        "isMgr"?: boolean;
      }[];
      "hasFilterMeta"?: boolean;
      "filterMeta"?: React.ReactNode;
      "isSkillList"?: boolean;
      "skills"?: readonly {
        "dim"?: string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "nameColor"?: string | number;
        "name"?: React.ReactNode;
        "changed"?: boolean;
        "isHead"?: boolean;
        "srcStatic"?: boolean;
        "src"?: React.ReactNode;
        "srcLink"?: boolean;
        "srcClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "hasFlag"?: boolean;
        "flag"?: React.ReactNode;
        "hasCat"?: boolean;
        "popTag"?: string | number;
        "catClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "catOpen"?: boolean | string | number | boolean;
        "catClose"?: () => void;
        "catBg"?: string | number;
        "catFg"?: string | number;
        "catName"?: React.ReactNode;
        "catOptions"?: readonly {
          "isOpt"?: boolean;
          "active"?: boolean | string | number;
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "optColor"?: string | number;
          "name"?: React.ReactNode;
          "tick"?: React.ReactNode;
          "isNew"?: boolean;
          "newClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "newOpen"?: boolean;
          "newVal"?: string | number;
          "newInput"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "newKey"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "isMgr"?: boolean;
        }[];
        "shortcutPicker"?: React.ReactNode;
        "tok"?: React.ReactNode;
        "tokTitle"?: string;
        "hasToggle"?: boolean;
        "on"?: boolean | string | number;
        "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "tBg"?: string | number;
        "tJust"?: string | number;
        "hasRow2"?: boolean;
        "descColor"?: string | number;
        "desc"?: React.ReactNode;
        "acts"?: readonly {
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "color"?: string | number;
          "label"?: React.ReactNode;
        }[];
        "hasExtHint"?: boolean;
        "extHint"?: React.ReactNode;
      }[];
      "isLocks"?: boolean;
      "locks"?: readonly {
        "name"?: React.ReactNode;
        "why"?: React.ReactNode;
        "hasTag"?: boolean;
        "tag"?: React.ReactNode;
      }[];
      "isChips"?: boolean;
      "chips"?: readonly {
        "on"?: boolean | string | number | boolean;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "cBg"?: string | number;
        "cBd"?: string | number;
        "cFg"?: string | number;
        "label"?: React.ReactNode;
      }[];
      "isBtns"?: boolean;
      "btns2"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "w"?: string | number;
        "bg"?: string | number;
        "fg"?: string | number;
        "bd"?: string | number;
        "label"?: React.ReactNode;
      }[];
      "isNote"?: boolean;
      "notePad"?: string | number;
      "noteRadius"?: string | number;
      "noteBg"?: string | number;
      "note"?: React.ReactNode;
      "hasNoteLink"?: boolean;
      "noteLinkClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "noteLink"?: React.ReactNode;
      "isWarnNote"?: boolean;
      "warnNote"?: React.ReactNode;
      "isPlainNote"?: boolean;
      "plainNote"?: React.ReactNode;
      "isSeg"?: boolean;
      "segCfg"?: boolean;
      "compactTop"?: boolean;
      "isColorCard"?: boolean;
      "isCard"?: boolean;
      "rows"?: readonly {
        "settingKey"?: string;
        "dir"?: string | number;
        "align"?: string | number;
        "gap"?: string | number;
        "minH"?: string | number;
        "sep"?: string | number;
        "labelColor"?: string | number;
        "label"?: React.ReactNode;
        "hasDesc"?: boolean;
        "desc"?: React.ReactNode;
        "hasWarn"?: boolean;
        "warn"?: React.ReactNode;
        "ctlW"?: string | number;
        "isToggle"?: boolean;
        "on"?: boolean | string | number;
        "lockFlag"?: boolean | string | number;
        "ctlTabi"?: string | number;
        "lockWhy"?: string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "tBg"?: string | number;
        "ctlCursor"?: string | number;
        "tJust"?: string | number;
        "isSelect"?: boolean;
        "valColor"?: string | number;
        "value"?: React.ReactNode;
        "ddOpen"?: boolean;
        "ddClose"?: () => void;
        "ddOptions"?: readonly {
          "active"?: boolean | string | number | boolean;
          "dead"?: boolean | string | number | boolean;
          "tabi"?: string | number;
          "why2"?: string | number;
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "live"?: boolean;
          "name"?: React.ReactNode;
          "why"?: React.ReactNode;
        }[];
        "hasSelNote"?: boolean;
        "selNote"?: React.ReactNode;
        "isSeg"?: boolean;
        "segs"?: readonly {
          "aria"?: boolean | string | number;
          "tabi"?: string | number;
          "why"?: string | number;
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "cursor"?: string | number;
          "weight"?: string | number;
          "color"?: string | number;
          "bg"?: string | number;
          "hoverColor"?: string | number;
          "name"?: React.ReactNode;
        }[];
        "isIconSeg"?: boolean;
        "iconSegs"?: readonly {
          "on"?: boolean | string | number;
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "bg"?: string | number;
          "bd"?: string | number;
          "mode"?: unknown;
          "weight"?: string | number;
          "color"?: string | number;
          "name"?: React.ReactNode;
        }[];
        "isInput"?: boolean;
        "input"?: React.ChangeEventHandler<HTMLInputElement | HTMLTextAreaElement>;
        "blur"?: React.FocusEventHandler<HTMLInputElement | HTMLTextAreaElement>;
        "inputKeyDown"?: React.KeyboardEventHandler<HTMLInputElement>;
        "inputMode"?: React.HTMLAttributes<HTMLInputElement>["inputMode"];
        "unitSuffix"?: React.ReactNode;
        "ph"?: string | number;
        "dval"?: string | number;
        "inputW"?: string | number;
        "pillSelects"?: readonly {
          "id"?: string;
          "ariaLabel"?: string;
          "valueLabel"?: React.ReactNode;
          "open"?: boolean;
          "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "close"?: () => void;
          "maxWidth"?: string;
          "minWidth"?: string;
          "topOption"?: {
            "label"?: React.ReactNode;
            "active"?: boolean;
            "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          };
          "options"?: readonly {
            "id"?: string;
            "label"?: React.ReactNode;
            "fontFamily"?: string;
            "active"?: boolean;
            "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          }[];
        }[];
        "isRangeSlider"?: boolean;
        "rangeMin"?: number;
        "rangeMax"?: number;
        "rangeStep"?: number;
        "rangeVal"?: number;
        "rangeInput"?: React.ChangeEventHandler<HTMLInputElement>;
        "rangeCommit"?: React.EventHandler<React.SyntheticEvent<HTMLInputElement>>;
        "isTextarea"?: boolean;
        "taMinH"?: string | number;
        "headerBadge"?: {
          "label"?: React.ReactNode;
          "value"?: React.ReactNode;
        };
        "isBtn"?: boolean;
        "btnWeight"?: string | number;
        "btnBg"?: string | number;
        "btnColor"?: string | number;
        "btnBorder"?: string | number;
        "btnLabel"?: React.ReactNode;
        "isSlider"?: boolean;
        "slide"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "pct"?: string | number;
        "valueText"?: React.ReactNode;
        "isBar"?: boolean;
        "barColor"?: string | number;
        "isRO"?: boolean;
        "roLock"?: boolean;
        "roColor"?: string | number;
        "roValue"?: React.ReactNode;
        "hasROLink"?: boolean;
        "roClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "roLink"?: React.ReactNode;
        "isSwatch"?: boolean;
        "swatches"?: readonly {
          "title"?: boolean | string | number | string | number;
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "color"?: string | number;
          "bd"?: string | number;
          "ring"?: string | number;
        }[];
        "hasActs"?: boolean;
        "acts"?: readonly {
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "c"?: string | number;
          "label"?: React.ReactNode;
        }[];
        "hasInh"?: boolean;
        "inhColor"?: string | number;
        "inhOvr"?: boolean;
        "inhText"?: React.ReactNode;
        "inhClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "inhAct"?: React.ReactNode;
      }[];
      "isExtDetail"?: boolean;
      "iconUrl"?: string;
      "back"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "crumb"?: React.ReactNode;
      "nameFont"?: string | number;
      "name"?: React.ReactNode;
      "hasState"?: boolean;
      "stateColor"?: string | number;
      "stateText"?: React.ReactNode;
      "sub"?: React.ReactNode;
      "meta"?: React.ReactNode;
      "acts"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "w"?: string | number;
        "bg"?: string | number;
        "fg"?: string | number;
        "bd"?: string | number;
        "label"?: React.ReactNode;
      }[];
      "hasHint"?: boolean;
      "hint"?: React.ReactNode;
      "prompts"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "t"?: React.ReactNode;
      }[];
      "givesTitle"?: React.ReactNode;
      "givesMeta"?: React.ReactNode;
      "cats"?: readonly {
        "kind"?: React.ReactNode;
        "n"?: React.ReactNode;
        "hasState"?: boolean;
        "stateColor"?: string | number;
        "stateDot"?: string | number;
        "state"?: React.ReactNode;
        "hasBtn"?: boolean;
        "btnClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "btn"?: React.ReactNode;
        "hasLink"?: boolean;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "link"?: React.ReactNode;
        "font"?: string | number;
        "items"?: React.ReactNode;
        "hasTag"?: boolean;
        "tag"?: React.ReactNode;
        "hasHint"?: boolean;
        "hint"?: React.ReactNode;
      }[];
      "permTitle"?: React.ReactNode;
      "permEmpty"?: boolean;
      "permNoneT"?: React.ReactNode;
      "permNoneD"?: React.ReactNode;
      "perms"?: readonly {
        "mk"?: React.ReactNode;
        "c"?: string | number;
        "t"?: React.ReactNode;
        "v"?: React.ReactNode;
        "mono"?: boolean;
      }[];
      "hasPermNote"?: boolean;
      "permNote"?: React.ReactNode;
      "hasPermNote2"?: boolean;
      "permNote2"?: React.ReactNode;
      "hasExtSet"?: boolean;
      "extSetCfg"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "extSetDead"?: boolean;
      "extSetDeadWhy"?: React.ReactNode;
      "extSet"?: readonly {
        "bd"?: string | number;
        "mk"?: React.ReactNode;
        "label"?: React.ReactNode;
        "hasDesc"?: boolean;
        "desc"?: React.ReactNode;
        "hasWarn"?: boolean;
        "warn"?: React.ReactNode;
        "isSeg"?: boolean;
        "segs"?: readonly {
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "weight"?: string | number;
          "color"?: string | number;
          "bg"?: string | number;
          "name"?: React.ReactNode;
        }[];
        "isSelect"?: boolean;
        "value"?: React.ReactNode;
        "ddOpen"?: boolean;
        "ddClose"?: () => void;
        "ddOptions"?: readonly {
          "active"?: boolean;
          "name"?: React.ReactNode;
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        }[];
        "isInput"?: boolean;
        "inputType"?: "text" | "number";
        "inputW"?: string | number;
        "input"?: React.ChangeEventHandler<HTMLInputElement>;
        "blur"?: React.FocusEventHandler<HTMLInputElement>;
        "isToggle"?: boolean;
        "on"?: boolean | string | number;
        "lockFlag"?: boolean | string | number;
        "ctlTabi"?: string | number;
        "lockWhy"?: string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "tBg"?: string | number;
        "tJust"?: string | number;
        "isTextarea"?: boolean;
        "ph"?: string | number;
        "dval"?: string | number;
        "taMinH"?: string | number;
      }[];
      "extSetDim"?: string | number;
      "extSetNote"?: React.ReactNode;
      "siteAdd"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "siteRules"?: readonly {
        "host"?: React.ReactNode;
        "summary"?: React.ReactNode;
        "btns"?: readonly {
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "color"?: string | number;
          "border"?: string | number;
          "label"?: React.ReactNode;
        }[];
      }[];
      "info"?: readonly {
        "k"?: React.ReactNode;
        "hasExt"?: boolean;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "font"?: string | number;
        "v"?: React.ReactNode;
        "plain"?: boolean;
        "hasBtn"?: boolean;
        "btnClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "btn"?: React.ReactNode;
      }[];
      "isList"?: boolean;
      "listCard"?: boolean;
      "items"?: readonly {
        "dim"?: string | number;
        "hasExtIcon"?: boolean;
        "iconUrl"?: string;
        "hasCheck"?: boolean;
        "hasCheckRowClick"?: boolean;
        "checked"?: boolean | string | number | boolean;
        "title"?: React.ReactNode;
        "lockFlag"?: boolean | string | number;
        "ctlTabi"?: string | number;
        "lockWhy"?: string | number;
        "checkClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "ctlCursor"?: string | number;
        "cBg"?: string | number;
        "cBd"?: string | number;
        "hasRadio"?: boolean;
        "radioOn"?: boolean | string | number | boolean;
        "radioClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "rBd"?: string | number;
        "radioX"?: boolean;
        "hasIcon"?: boolean;
        "iconBg"?: string | number;
        "iconColor"?: string | number;
        "p1"?: string | number;
        "p2"?: string | number;
        "hasAvatar"?: boolean;
        "avatarBg"?: string | number;
        "avatarColor"?: string | number;
        "avatarText"?: React.ReactNode;
        "hasRowClick"?: boolean;
        "rowClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "titleFont"?: string | number;
        "hasOrigin"?: boolean;
        "codeOrigin"?: boolean;
        "toggleLabel"?: string;
        "origin"?: React.ReactNode;
        "sub"?: React.ReactNode;
        "plainTitle"?: boolean;
        "hasSub"?: boolean;
        "subColor"?: string | number;
        "hasKey"?: boolean;
        "keyText"?: React.ReactNode;
        "hasEye"?: boolean;
        "keyReveal"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "hasMeta"?: boolean;
        "metaColor"?: string | number;
        "metaFont"?: string | number;
        "meta"?: React.ReactNode;
        "hasKeyEdit"?: boolean;
        "keyClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "keyFont"?: string | number;
        "keyColor"?: string | number;
        "keyBorder"?: string | number;
        "keyRing"?: string | number;
        "keyLabel"?: React.ReactNode;
        "hasLink"?: boolean;
        "linkClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "linkText"?: React.ReactNode;
        "hasHint"?: boolean;
        "hint"?: React.ReactNode;
        "hasToggle"?: boolean;
        "on"?: boolean | string | number;
        "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "tBg"?: string | number;
        "tJust"?: string | number;
        "btnOpacity"?: string | number;
        "btns"?: readonly {
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "title"?: string | number;
          "bg"?: string | number;
          "color"?: string | number;
          "border"?: string | number;
          "label"?: React.ReactNode;
        }[];
        "hasChev"?: boolean;
        "chevLabel"?: boolean | string | number | string | number;
        "chevClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "chevExpanded"?: boolean | string | number;
        "chevRot"?: string | number;
        "kvOpen"?: boolean;
        "kvs"?: readonly {
          "k"?: React.ReactNode;
          "v"?: React.ReactNode;
          "hasNote"?: boolean;
          "note"?: React.ReactNode;
        }[];
        "expanded"?: boolean;
        "maskedKey"?: React.ReactNode;
        "reveal"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "baseUrl"?: string | number;
        "models"?: readonly {
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "bg"?: string | number;
          "color"?: string | number;
          "bd"?: string | number;
          "on"?: boolean;
          "name"?: React.ReactNode;
        }[];
        "removeCred"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "isEmpty"?: boolean;
      "emptyText"?: React.ReactNode;
      "hasFooter"?: boolean;
      "footerClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "footerPlus"?: boolean;
      "footerLabel"?: React.ReactNode;
      "hasFooterAlt"?: boolean;
      "footerAltClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "footerAlt"?: React.ReactNode;
      "hasBottom"?: boolean;
      "bottomText"?: React.ReactNode;
      "bottomBtns"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "bg"?: string | number;
        "color"?: string | number;
        "border"?: string | number;
        "label"?: React.ReactNode;
      }[];
      "isThemes"?: boolean;
      "isThemeFooter"?: boolean;
      "isPlaceholder"?: boolean;
      "p1"?: string | number;
      "p2"?: string | number;
      "line1"?: React.ReactNode;
      "line2"?: React.ReactNode;
      "isTopBar"?: boolean;
      "responsiveTopbar"?: boolean;
      "hasSearch"?: boolean;
      "searchVal"?: string | number;
      "searchInput"?: (value: string) => void;
      "searchPh"?: string | number;
      "filters"?: readonly {
        "open"?: boolean | string | number | boolean;
        "close"?: () => void;
        "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "label"?: React.ReactNode;
        "value"?: React.ReactNode;
        "options"?: readonly {
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "bg"?: string | number;
          "name"?: React.ReactNode;
          "active"?: boolean;
        }[];
      }[];
      "topText"?: React.ReactNode;
      "topLinks"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "label"?: React.ReactNode;
      }[];
      "isAgentHead"?: boolean;
      "markClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "headMark"?: string | number;
      "swatchOpen"?: boolean;
      "swatches"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "title"?: string | number | boolean | string | number;
        "color"?: string | number;
        "bd"?: string | number;
        "ring"?: string | number;
      }[];
      "nameStatic"?: boolean;
      "nameClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "headName"?: React.ReactNode;
      "nameEdit"?: boolean;
      "nameChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "editDone"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "tagStatic"?: boolean;
      "tagClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "headTag"?: React.ReactNode;
      "tagEdit"?: boolean;
      "tagChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "isTriple"?: boolean;
      "triple"?: readonly {
        "title"?: React.ReactNode;
        "main"?: React.ReactNode;
        "sub"?: React.ReactNode;
        "hasSub2"?: boolean;
        "sub2"?: React.ReactNode;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "isModList"?: boolean;
      "mods"?: readonly {
        "chevClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "name"?: React.ReactNode;
        "hasSrc"?: boolean;
        "srcText"?: React.ReactNode;
        "hasSrcLink"?: boolean;
        "srcClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "sync"?: boolean;
        "hasStatus"?: boolean;
        "statusColor"?: string | number;
        "status"?: React.ReactNode;
        "tok"?: React.ReactNode;
        "chevRot"?: string | number;
        "viewOpen"?: boolean;
        "hasBody"?: boolean;
        "body"?: React.ReactNode;
        "hasMore"?: boolean;
        "moreClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "moreLabel"?: React.ReactNode;
        "hasManifest"?: boolean;
        "manifest"?: readonly {
          "layer"?: React.ReactNode;
          "name"?: React.ReactNode;
          "tok"?: React.ReactNode;
        }[];
        "hasManifestMore"?: boolean;
        "manifestMore"?: React.ReactNode;
        "acts"?: readonly {
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "color"?: string | number;
          "label"?: React.ReactNode;
        }[];
        "editing"?: boolean;
        "editName"?: string | number;
        "nameChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "layerClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "editLayer"?: React.ReactNode;
        "layerOpen"?: boolean;
        "layerOptions"?: readonly {
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "name"?: React.ReactNode;
        }[];
        "editBody"?: string | number;
        "bodyChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "cancel"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "save"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "isStack"?: boolean;
      "stackTotal"?: React.ReactNode;
      "stack"?: readonly {
        "layer"?: React.ReactNode;
        "pct"?: string | number;
        "color"?: string | number;
        "over"?: boolean;
        "tok"?: React.ReactNode;
      }[];
      "stackClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "isPermSum"?: boolean;
      "permTier"?: React.ReactNode;
      "permCapText"?: React.ReactNode;
      "permApproval"?: React.ReactNode;
      "permClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "isStats"?: boolean;
      "stats"?: readonly {
        "sep"?: string | number;
        "value"?: React.ReactNode;
        "label"?: React.ReactNode;
      }[];
      "isHeat"?: boolean;
      "heatTitle"?: React.ReactNode;
      "heatLegend"?: React.ReactNode;
      "heatColumnCount"?: number;
      "heatSegs"?: readonly {
        "on"?: boolean;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "weight"?: string | number;
        "color"?: string | number;
        "bg"?: string | number;
        "name"?: React.ReactNode;
      }[];
      "heat"?: readonly {
        "click"?: () => void;
        "label"?: string;
        "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "cells"?: readonly {
          "click"?: () => void;
          "partial"?: boolean;
          "label"?: string;
          "hidden"?: boolean;
          "enter"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "leave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "bg"?: string;
        }[];
      }[];
      "months"?: readonly {
        "name"?: React.ReactNode;
        "column"?: string;
      }[];
      "isDuo"?: boolean;
      "duoLeftTitle"?: React.ReactNode;
      "duoLeftMeta"?: React.ReactNode;
      "duoRows"?: readonly {
        "k"?: React.ReactNode;
        "v"?: React.ReactNode;
      }[];
      "duoRightTitle"?: React.ReactNode;
      "duoRightLabel"?: string;
      "duoRightMeta"?: React.ReactNode;
      "duoEmptyText"?: React.ReactNode;
      "duoBars"?: readonly {
        "click"?: () => void;
        "name"?: React.ReactNode;
        "title"?: string;
        "pct"?: string | number;
        "color"?: string | number;
        "pctText"?: React.ReactNode;
      }[];
      "isPersona"?: boolean;
      "psetRenaming"?: boolean;
      "psetName"?: React.ReactNode;
      "psetNameChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "psetRenameDone"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "psetStatic"?: boolean;
      "psetOpen"?: boolean | string | number | boolean;
      "psetClose"?: () => void;
      "psetToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "psetIsDefault"?: boolean;
      "hasInh"?: boolean;
      "inhClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "inhAct"?: React.ReactNode;
      "psetActs"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "color"?: string | number;
        "label"?: React.ReactNode;
      }[];
      "psetOptions"?: readonly {
        "on"?: boolean | string | number | boolean;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "name"?: React.ReactNode;
        "role"?: React.ReactNode;
      }[];
      "psetSources"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "label"?: React.ReactNode;
      }[];
      "compile"?: readonly {
        "c"?: string | number;
        "t"?: React.ReactNode;
        "sep"?: boolean;
      }[];
      "refHas"?: boolean;
      "refClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "refLabel"?: React.ReactNode;
      "refZero"?: React.ReactNode;
      "refOpen"?: boolean;
      "refRows"?: readonly {
        "name"?: React.ReactNode;
        "kind"?: React.ReactNode;
      }[];
      "chainActs"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "label"?: React.ReactNode;
      }[];
      "chainNote"?: React.ReactNode;
      "chain"?: readonly {
        "drag"?: string | number;
        "dragStart"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "dragOver"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "dragEnd"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "drop"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "dropBd"?: string | number;
        "opacity"?: string | number;
        "no"?: React.ReactNode;
        "nameColor"?: string | number;
        "name"?: React.ReactNode;
        "kindBg"?: string | number;
        "kindColor"?: string | number;
        "kind"?: React.ReactNode;
        "srcStatic"?: boolean;
        "src"?: React.ReactNode;
        "srcLink"?: boolean;
        "srcClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "hasWhy"?: boolean;
        "why"?: React.ReactNode;
        "slug"?: React.ReactNode;
        "slugMono"?: boolean;
        "tok"?: React.ReactNode;
        "edit"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "on"?: boolean | string | number;
        "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "tBg"?: string | number;
        "tJust"?: string | number;
        "del"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "advToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "advOpen"?: boolean | string | number | boolean;
      "advLabel"?: React.ReactNode;
      "advSummary"?: React.ReactNode;
      "advPanel"?: React.ReactNode;
      "advActs"?: readonly {
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "label"?: React.ReactNode;
      }[];
      "sampToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "sampOpen"?: boolean | string | number | boolean;
      "sampLabel"?: React.ReactNode;
      "sampSummary"?: React.ReactNode;
      "sampSummaryActive"?: boolean;
      "sampPanel"?: React.ReactNode;
      "samp"?: readonly {
        "nameColor"?: string | number;
        "k"?: React.ReactNode;
        "ok"?: boolean;
        "tagBg"?: string | number;
        "tagColor"?: string | number;
        "tag"?: React.ReactNode;
        "aria"?: boolean | string | number;
        "tabi"?: string | number;
        "why"?: string | number;
        "slide"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "cursor"?: string | number;
        "dim"?: string | number;
        "fill"?: string | number;
        "pct"?: string | number;
        "valColor"?: string | number;
        "val"?: React.ReactNode;
        "togg"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "actColor"?: string | number;
        "act"?: React.ReactNode;
        "no"?: boolean;
        "noText"?: React.ReactNode;
      }[];
      "sampNote"?: React.ReactNode;
      "isExec"?: boolean;
      "cols"?: string | number;
      "sections"?: readonly {
        "title"?: React.ReactNode;
        "hasNote"?: boolean;
        "note"?: React.ReactNode;
        "noNote"?: boolean;
        "hasAct"?: boolean;
        "actClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "act"?: React.ReactNode;
        "sub"?: React.ReactNode;
        "rows"?: readonly {
          "on"?: boolean | string | number;
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "bg"?: string | number;
          "dim"?: string | number;
          "mbg"?: string | number;
          "mfg"?: string | number;
          "noIco"?: boolean;
          "mark"?: React.ReactNode;
          "hasIco"?: boolean;
          "pid"?: unknown;
          "font"?: string | number;
          "name"?: React.ReactNode;
          "meta"?: React.ReactNode;
          "tooltip"?: string;
          "tags"?: readonly {
            "c"?: string | number;
            "t"?: React.ReactNode;
          }[];
        }[];
        "isEmpty"?: boolean;
        "empty"?: React.ReactNode;
      }[];
      "isCaption"?: boolean;
      "caption"?: React.ReactNode;
    }[];
    "themeModes"?: readonly {
      "id"?: "system" | "light" | "dark";
      "label"?: string;
      "active"?: boolean;
      "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    }[];
    "themeModeSplit"?: {
      "enabled"?: boolean;
      "target"?: "light" | "dark";
      "pickLight"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "pickDark"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    };
    "themeSelect"?: {
      "label"?: React.ReactNode;
      "bg"?: string;
      "bd"?: string;
      "ac"?: string;
      "open"?: boolean;
      "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "close"?: () => void;
      "importLabel"?: string;
      "importClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "copyLabel"?: string;
      "copyClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    };
    "themeOptions"?: readonly {
      "id"?: string;
      "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "cardBorder"?: string | number;
      "active"?: boolean;
      "bg"?: string | number;
      "bd"?: string | number;
      "tx"?: string | number;
      "s1"?: string | number;
      "bub"?: string | number;
      "ac"?: string | number;
      "name"?: React.ReactNode;
    }[];
    "themeAccent"?: {
      "settingKey"?: string;
      "label"?: React.ReactNode;
      "desc"?: React.ReactNode;
      "selectLabel"?: React.ReactNode;
      "selectDotColor"?: string;
      "showSelectDot"?: boolean;
      "open"?: boolean;
      "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "close"?: () => void;
      "options"?: readonly {
        "id"?: string;
        "label"?: React.ReactNode;
        "dotColor"?: string;
        "hasDot"?: boolean;
        "active"?: boolean;
        "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "isCustom"?: boolean;
      "customPill"?: {
        "inputLabel"?: string;
        "pickerLabel"?: string;
        "swatchColor"?: string;
        "pickerHex"?: string;
        "dval"?: string;
        "inputW"?: string;
        "locked"?: boolean;
        "pickerOpen"?: boolean;
        "pickerToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "pickerClose"?: () => void;
        "previewHex"?: (hex: string) => void;
        "commitHex"?: (hex: string) => void;
        "input"?: React.ChangeEventHandler<HTMLInputElement>;
        "blur"?: React.FocusEventHandler<HTMLInputElement>;
        "keyDown"?: React.KeyboardEventHandler<HTMLInputElement>;
      };
    };
    "themeColorRows"?: readonly {
      "settingKey"?: string;
      "label"?: React.ReactNode;
      "pickerLabel"?: string;
      "desc"?: React.ReactNode;
      "swatchColor"?: string;
      "pickerHex"?: string;
      "dval"?: string;
      "ph"?: string;
      "inputW"?: string;
      "locked"?: boolean;
      "overridden"?: boolean;
      "resetLabel"?: React.ReactNode;
      "resetClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "pickerOpen"?: boolean;
      "pickerToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "pickerClose"?: () => void;
      "previewHex"?: (hex: string) => void;
      "commitHex"?: (hex: string) => void;
      "pickColor"?: React.ChangeEventHandler<HTMLInputElement>;
      "input"?: React.ChangeEventHandler<HTMLInputElement>;
      "blur"?: React.FocusEventHandler<HTMLInputElement>;
      "keyDown"?: React.KeyboardEventHandler<HTMLInputElement>;
    }[];
    "themeFont"?: {
      "settingKey"?: string;
      "label"?: React.ReactNode;
      "valueLabel"?: React.ReactNode;
      "open"?: boolean;
      "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "close"?: () => void;
      "systemOption"?: {
        "label"?: React.ReactNode;
        "active"?: boolean;
        "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      };
      "options"?: readonly {
        "family"?: string;
        "active"?: boolean;
        "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
    };
    "themeAdvOpen"?: boolean;
    "themeAdvCount"?: number;
    "themeAdvToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "themeAdvRows"?: readonly {
      "settingKey"?: string;
      "label"?: React.ReactNode;
      "pickerLabel"?: string;
      "desc"?: React.ReactNode;
      "swatchColor"?: string;
      "pickerHex"?: string;
      "dval"?: string;
      "ph"?: string;
      "inputW"?: string;
      "locked"?: boolean;
      "overridden"?: boolean;
      "resetLabel"?: React.ReactNode;
      "resetClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "pickerOpen"?: boolean;
      "pickerToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "pickerClose"?: () => void;
      "previewHex"?: (hex: string) => void;
      "commitHex"?: (hex: string) => void;
      "pickColor"?: React.ChangeEventHandler<HTMLInputElement>;
      "input"?: React.ChangeEventHandler<HTMLInputElement>;
      "blur"?: React.FocusEventHandler<HTMLInputElement>;
      "keyDown"?: React.KeyboardEventHandler<HTMLInputElement>;
    }[];
    "themeResetClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "themeHasCustom"?: boolean;
    "asmOpen"?: boolean;
    "asmClose"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "asmCount"?: string | number;
    "asmTotalText"?: string | number;
    "asmCopy"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "asmCopied"?: boolean;
    "asmSections"?: readonly {
      "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "rot"?: string | number;
      "label"?: React.ReactNode;
      "open"?: boolean;
      "body"?: React.ReactNode;
    }[];
    "libOpen"?: boolean;
    "libClose"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "libCount"?: React.ReactNode;
    "libNew"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "libNote"?: React.ReactNode;
    "libQ"?: string | number;
    "libInput"?: (value: string) => void;
    "libFilters"?: readonly {
      "label"?: React.ReactNode;
      "opts"?: readonly {
        "on"?: boolean | string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "color"?: string | number;
        "bg"?: string | number;
        "name"?: React.ReactNode;
      }[];
    }[];
    "libRows"?: readonly {
      "dim"?: string | number;
      "name"?: React.ReactNode;
      "kind"?: React.ReactNode;
      "official"?: boolean;
      "addAria"?: boolean | string | number;
      "addTabi"?: string | number;
      "addClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "addColor"?: string | number;
      "addBd"?: string | number;
      "addLabel"?: React.ReactNode;
      "editClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "unlinkClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "delAria"?: boolean | string | number;
      "delTabi"?: string | number;
      "delWhy"?: string | number;
      "delClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "delColor"?: string | number;
      "delBd"?: string | number;
      "descColor"?: string | number;
      "desc"?: React.ReactNode;
      "slug"?: React.ReactNode;
      "ver"?: React.ReactNode;
      "tok"?: React.ReactNode;
      "refs"?: React.ReactNode;
      "pkgStatic"?: boolean;
      "pkg"?: React.ReactNode;
      "pkgLink"?: boolean;
      "pkgClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    }[];
    "libEmptyOn"?: boolean;
    "subOpen"?: boolean;
    "subClose"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "subIsPick"?: boolean;
    "subProvs"?: readonly {
      "on"?: boolean | string | number;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "bg"?: string | number;
      "bd"?: string | number;
      "mbg"?: string | number;
      "mfg"?: string | number;
      "noIco"?: boolean;
      "mark"?: React.ReactNode;
      "hasIco"?: boolean;
      "pid"?: unknown;
      "name"?: React.ReactNode;
      "meta"?: React.ReactNode;
      "stateColor"?: string | number;
      "state"?: React.ReactNode;
    }[];
    "subNote"?: React.ReactNode;
    "subStart"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "subIsWait"?: boolean;
    "subName"?: string | number;
    "subCode"?: React.ReactNode;
    "subBack"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "subFinish"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "subIsDone"?: boolean;
    "subIsManage"?: boolean;
    "subTitle"?: React.ReactNode;
    "subManageAvailable"?: boolean;
    "subManage"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "subRelogin"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "subAccountRows"?: readonly {
      "k"?: React.ReactNode;
      "v"?: React.ReactNode;
    }[];
    "subModelsEmpty"?: boolean;
    "subModelSelector"?: React.ReactNode;
    "subSaveWl"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "subSave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "edShow"?: boolean;
    "edClose"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "edCompact"?: boolean;
    "edCrumb"?: React.ReactNode;
    "edLabel"?: string;
    "edBusy"?: boolean;
    "edTag"?: React.ReactNode;
    "edHeadActs"?: readonly {
      "disabled"?: boolean;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "w"?: string | number;
      "fg"?: string | number;
      "bg"?: string | number;
      "bd"?: string | number;
      "label"?: React.ReactNode;
    }[];
    "edHasTabs"?: boolean;
    "edTabs"?: readonly {
      "on"?: boolean | string | number;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "weight"?: string | number;
      "fg"?: string | number;
      "bg"?: string | number;
      "name"?: React.ReactNode;
    }[];
    "edShowMeta"?: boolean;
    "edMetadataContent"?: React.ReactNode;
    "edPlainFields"?: boolean;
    "edHasNote"?: boolean;
    "edNoteBg"?: string | number;
    "edNote"?: React.ReactNode;
    "edMetas"?: readonly {
      "label"?: React.ReactNode;
      "resColor"?: string | number;
      "res"?: React.ReactNode;
      "isArea"?: boolean;
      "text"?: React.ReactNode;
      "change"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "ph"?: string | number;
      "font"?: string | number;
      "isLine"?: boolean;
      "inputType"?: React.HTMLInputTypeAttribute;
      "isRO"?: boolean;
      "hasSegs"?: boolean;
      "segs"?: readonly {
        "on"?: boolean | string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "weight"?: string | number;
        "color"?: string | number;
        "bg"?: string | number;
        "name"?: React.ReactNode;
      }[];
      "hasChips"?: boolean;
      "chips"?: readonly {
        "on"?: boolean | string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "bg"?: string | number;
        "color"?: string | number;
        "border"?: string | number;
        "agent"?: boolean;
        "name"?: React.ReactNode;
      }[];
      "hasInput"?: boolean;
      "inputVal"?: string | number;
      "inputChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "inputPh"?: string | number;
      "inputW"?: string | number;
      "hasTagLike"?: boolean;
      "tagChips"?: readonly {
        "name"?: React.ReactNode;
        "aria"?: boolean | string | number;
        "remove"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "tagFont"?: string | number;
      "hasTagPicker"?: boolean;
      "tagPicker"?: {
        "popKey"?: string | number;
        "openClick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "close"?: () => void;
        "open"?: boolean | string | number | boolean;
        "q"?: string | number;
        "qInput"?: (value: string) => void;
        "groups"?: readonly {
          "extName"?: React.ReactNode;
          "rows"?: readonly {
            "active"?: boolean | string | number;
            "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
            "rowColor"?: string | number;
            "name"?: React.ReactNode;
            "desc"?: React.ReactNode;
            "tick"?: React.ReactNode;
          }[];
        }[];
        "noHit"?: boolean;
      };
      "hasTagInput"?: boolean;
      "tagInput"?: {
        "value"?: string | number;
        "change"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "key"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "ph"?: string | number;
        "w"?: string | number;
      };
      "tagEmptyOn"?: boolean;
      "tagEmpty"?: React.ReactNode;
      "tok"?: React.ReactNode;
      "hasHint"?: boolean;
      "hintLines"?: readonly {
        "t"?: React.ReactNode;
      }[];
    }[];
    "edHasFiles"?: boolean;
    "edFilesMeta"?: React.ReactNode;
    "edFiles"?: readonly {
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "name"?: React.ReactNode;
      "size"?: React.ReactNode;
    }[];
    "edFileAdd"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "edFilesHint"?: readonly {
      "t"?: React.ReactNode;
    }[];
    "edShowDoc"?: boolean;
    "edDocumentFill"?: boolean;
    "edDoc"?: readonly {
      "isUL"?: boolean;
      "items"?: readonly {
        "text"?: string | number;
        "change"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
      "ro"?: boolean;
      "isH"?: boolean;
      "text"?: string | number;
      "change"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "ph"?: string | number;
      "isP"?: boolean;
      "isQ"?: boolean;
    }[];
    "edHasFoot"?: boolean;
    "edFootHint"?: React.ReactNode;
    "edActs"?: readonly {
      "disabled"?: boolean;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "w"?: string | number;
      "bg"?: string | number;
      "fg"?: string | number;
      "bd"?: string | number;
      "label"?: React.ReactNode;
    }[];
    "apiOpen"?: boolean;
    "apiClose"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiSub"?: React.ReactNode;
    "apiProvs"?: readonly {
      "pid"?: string;
      "on"?: boolean | string | number;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "bg"?: string | number;
      "dot"?: string | number;
      "name"?: React.ReactNode;
    }[];
    "apiAddProv"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiIsFresh"?: boolean;
    "apiAddBg"?: string | number;
    "apiVendor"?: {
      "label"?: React.ReactNode;
      "open"?: boolean;
      "toggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "opts"?: readonly {
        "name"?: React.ReactNode;
        "active"?: boolean;
        "bg"?: string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      }[];
    };
    "apiNameVal"?: string | number;
    "apiNamePh"?: string | number;
    "apiAddIsCustom"?: boolean;
    "apiNameChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiName"?: React.ReactNode;
    "apiUrl"?: string | number;
    "apiUrlChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiAddKey"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiKeys"?: readonly {
      "bg"?: string | number;
      "dot"?: string | number;
      "pick"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "name"?: React.ReactNode;
      "val"?: React.ReactNode;
      "cur"?: boolean;
      "setCur"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "copy"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "del"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    }[];
    "apiKeysEmpty"?: boolean;
    "apiKeysEmptyText"?: React.ReactNode;
    "apiKeyName"?: string | number;
    "apiKeyNameChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiKeyVal"?: string | number;
    "apiKeyValChange"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiEye"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiStateColor"?: string | number;
    "apiState"?: string | number;
    "apiCanRemove"?: boolean;
    "apiRemove"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiTest"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiSave"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "apiModelsNone"?: boolean;
    "apiModelsEmpty"?: React.ReactNode;
    "apiModelSelector"?: React.ReactNode;
    "apiModels"?: readonly {
      "kind"?: React.ReactNode;
      "rows"?: readonly {
        "dis"?: boolean | string | number;
        "live"?: boolean;
        "on"?: boolean | string | number;
        "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "cBd"?: string | number;
        "cBg"?: string | number;
        "tail"?: React.ReactNode;
        "id"?: React.ReactNode;
        "sees"?: boolean;
        "kindOpen"?: boolean | string | number | boolean;
        "kindToggle"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
        "kindLabel"?: React.ReactNode;
        "posR"?: string | number;
        "posT"?: string | number;
        "kindOptions"?: readonly {
          "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
          "bg"?: string | number;
          "name"?: React.ReactNode;
          "active"?: boolean;
        }[];
      }[];
    }[];
    "cliOpen"?: boolean;
    "cliClose"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "cliSub"?: React.ReactNode;
    "cliList"?: readonly {
      "on"?: boolean | string | number;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "bg"?: string | number;
      "dot"?: string | number;
      "name"?: React.ReactNode;
      "sub"?: React.ReactNode;
    }[];
    "cliName"?: React.ReactNode;
    "cliDesc"?: React.ReactNode;
    "cliRows"?: readonly {
      "k"?: React.ReactNode;
      "c"?: string | number;
      "v"?: React.ReactNode;
      "tail"?: React.ReactNode;
    }[];
    "cliShowAll"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "cliKeepCur"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "cliWlNote"?: React.ReactNode;
    "cliWlCount"?: React.ReactNode;
    "cliWlOnCount"?: React.ReactNode;
    "cliQ"?: string | number;
    "cliQInput"?: (value: string) => void;
    "cliModels"?: readonly {
      "on"?: boolean | string | number | boolean;
      "click"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
      "cBg"?: string | number;
      "cBd"?: string | number;
      "vendor"?: React.ReactNode;
      "name"?: React.ReactNode;
      "id"?: React.ReactNode;
    }[];
    "cliModelsEmpty"?: boolean;
    "cliModelsEmptyText"?: React.ReactNode;
    "cliSaveWl"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "cliLogin"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
    "cliRefresh"?: React.EventHandler<React.SyntheticEvent<HTMLElement>>;
  };
};
export interface ConfigurationTemplateSlots {
  EditorTag?: () => React.ReactNode;
  EditorDocument?: () => React.ReactNode;
  FileIcon?: (props: {
    "kind"?: unknown;
    "path"?: unknown;
    "size"?: unknown;
    "mode"?: unknown;
    "color"?: unknown;
    "pid"?: unknown;
    "mark"?: unknown;
  }) => React.ReactNode;
}
type ConfigurationBlock = NonNullable<NonNullable<ConfigurationTemplateValues['v']>['setBlocks']>[number]
const UsageHeatGrid = memo(function UsageHeatGrid({ heat, heatColumnCount = 52 }: Pick<ConfigurationBlock, 'heat' | 'heatColumnCount'>) {
  const grid = useRef<HTMLDivElement>(null)
  const weekly = Boolean(heat?.[0]?.label)
  const last = heat?.length ? heat.length - 1 : 0
  useEffect(() => {
    const scroll = grid.current?.parentElement?.parentElement
    if (scroll) scroll.scrollLeft = scroll.scrollWidth
  }, [last])
  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const buttons = [...event.currentTarget.querySelectorAll('button')]
    const index = buttons.indexOf(event.target as HTMLButtonElement)
    const step = weekly || heat?.[0]?.cells?.length === 1 ? 1 : 7
    const target = new Map([['ArrowLeft', index - step], ['ArrowRight', index + step], ['ArrowUp', index - 1], ['ArrowDown', index + 1], ['Home', 0], ['End', buttons.length - 1]]).get(event.key)
    if (target === undefined || index < 0) return
    event.preventDefault()
    buttons[Math.max(0, Math.min(buttons.length - 1, target))]?.focus()
  }
  return <div ref={grid} onKeyDown={move} className="hbs-overview-heat" style={{ gridTemplateColumns: `repeat(${heatColumnCount},minmax(0,1fr))` }}>
    {heat?.map((column, columnIndex) => {
      const cells = column.cells?.map((cell, index) => {
        const style = { background: cell.bg, visibility: cell.hidden ? 'hidden' as const : undefined }
        return cell.label
          ? <button key={index} type="button" className="hbs-overview-heat__cell" data-partial={cell.partial || undefined} aria-label={cell.label} tabIndex={columnIndex === last && !column.cells?.[index + 1]?.label ? 0 : -1} onFocus={cell.enter} onBlur={cell.leave} onMouseEnter={cell.enter} onMouseLeave={cell.leave} onClick={cell.click} style={style} />
          : <span key={index} className="hbs-overview-heat__cell" aria-hidden="true" style={style} />
      })
      return column.label
        ? <button type="button" key={columnIndex} className="hbs-overview-heat__column" aria-label={column.label} tabIndex={columnIndex === last ? 0 : -1} onFocus={column.enter} onBlur={column.leave} onMouseEnter={column.enter} onMouseLeave={column.leave} onClick={column.click}>{cells}</button>
        : <div key={columnIndex} className="hbs-overview-heat__column">{cells}</div>
    })}
  </div>
})

function ExtensionIconTile({ iconUrl, size = 44, radius = 11, glyphSize = 20 }: { iconUrl?: string; size?: number; radius?: number; glyphSize?: number }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const showImage = Boolean(iconUrl && failedUrl !== iconUrl)
  return (
    <div aria-hidden="true" style={{
      "flex": "none",
      "width": `${size}px`,
      "height": `${size}px`,
      "borderRadius": `${radius}px`,
      "background": "var(--code-bg)",
      "border": "1px solid var(--border-subtle)",
      "overflow": "hidden",
      "display": "flex",
      "alignItems": "center",
      "justifyContent": "center"
    } as CSSProperties}>
      {showImage ? (
        <img
          src={iconUrl}
          alt=""
          draggable={false}
          onError={() => setFailedUrl(iconUrl ?? null)}
          style={{ "width": "100%", "height": "100%", "objectFit": "cover", "display": "block" } as CSSProperties}
        />
      ) : (
        <svg width={glyphSize} height={glyphSize} viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9 3H5a2 2 0 0 0-2 2v4m6-6h6m4 0h-4m10 6V5a2 2 0 0 0-2-2m2 6v6m0 4v-4M15 21h6a2 2 0 0 0 2-2M9 21h6M3 15v6a2 2 0 0 0 2 2h4M3 15V9" />
          <path d="M9 9h6v6H9z" />
        </svg>
      )}
    </div>
  )
}

type ThemeColorRowItem = NonNullable<NonNullable<ConfigurationTemplateValues["v"]>["themeColorRows"]>[number]

function ThemeBadgeIcon({
  bg,
  bd,
  fg,
  size = 20,
}: {
  bg?: string | number
  bd?: string | number
  fg?: string | number
  size?: number
}) {
  return (
    <span aria-hidden="true" style={{
      "flex": "none",
      "width": `${size}px`,
      "height": `${size}px`,
      "borderRadius": "50%",
      "background": bg ?? "var(--surface-1)",
      "border": "1px solid " + (bd ?? "var(--border-subtle)"),
      "display": "inline-flex",
      "alignItems": "center",
      "justifyContent": "center",
      "color": fg ?? "var(--accent)",
      "boxSizing": "border-box"
    } as CSSProperties}>
      <svg aria-hidden="true" width={Math.round(size * 0.68)} height={Math.round(size * 0.48)} viewBox="0 0 18 12" fill="none">
        <path d="M1.6 10.2 L4.9 1.8 L8.2 10.2 M2.8 7.6 H7.0" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M10.7 5.3 C11.3 4.5 12.2 4.2 13.3 4.2 C14.7 4.2 15.5 4.9 15.5 6.2 V10.2 M15.5 7.1 C14.6 6.9 13.6 6.9 12.6 7.1 C11.3 7.3 10.4 7.9 10.4 8.9 C10.4 9.8 11.2 10.3 12.4 10.3 C13.8 10.3 14.9 9.7 15.5 8.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}

function ThemeModeMiniPane({ dark, compact = false }: { dark: boolean; compact?: boolean }) {
  const rail = dark ? "#151515" : "#F3F1EC"
  const surface = dark ? "#1F1F1F" : "#FFFFFF"
  const border = dark ? "#323232" : "#E5E0D7"
  const dot = dark ? "#454545" : "#CFC8BC"
  const line1 = dark ? "#5A5A5A" : "#C8C2B7"
  const line2 = dark ? "#3E3E3E" : "#DED9CF"
  const accent = "var(--accent)"
  const composerBg = dark ? "#262626" : "#F8F7F4"
  const padX = compact ? "3px" : "6px"
  return (
    <div style={{ "flex": "1", "minWidth": "0", "height": "100%", "display": "flex" } as CSSProperties}>
      <div style={{
        "width": compact ? "8px" : "14px",
        "flex": "none",
        "background": rail,
        "borderRight": "1px solid " + border,
        "padding": compact ? "4px 2px" : "5px 3.5px",
        "boxSizing": "border-box"
      } as CSSProperties}>
        <div style={{
          "width": compact ? "3.5px" : "5px",
          "height": compact ? "3.5px" : "5px",
          "borderRadius": "50%",
          "background": dot
        } as CSSProperties} />
      </div>
      <div style={{
        "flex": "1",
        "minWidth": "0",
        "background": surface,
        "position": "relative"
      } as CSSProperties}>
        <div style={{
          "position": "absolute",
          "top": "6px",
          "left": padX,
          "width": "58%",
          "height": "2.5px",
          "borderRadius": "2px",
          "background": line1
        } as CSSProperties} />
        <div style={{
          "position": "absolute",
          "top": "11px",
          "left": padX,
          "width": "40%",
          "height": "2.5px",
          "borderRadius": "2px",
          "background": line2
        } as CSSProperties} />
        <div style={{
          "position": "absolute",
          "top": "17px",
          "right": padX,
          "width": "52%",
          "height": "3px",
          "borderRadius": "2px",
          "background": accent
        } as CSSProperties} />
        <div style={{
          "position": "absolute",
          "left": padX,
          "right": padX,
          "bottom": "4px",
          "height": "7px",
          "borderRadius": "999px",
          "background": composerBg,
          "border": "1px solid " + border,
          "display": "flex",
          "alignItems": "center",
          "justifyContent": "flex-end",
          "padding": "0 1.5px",
          "boxSizing": "border-box"
        } as CSSProperties}>
          <div style={{
            "width": "3.5px",
            "height": "3.5px",
            "borderRadius": "50%",
            "background": accent
          } as CSSProperties} />
        </div>
      </div>
    </div>
  )
}

function ThemeModeThumbnail({ kind }: { kind: "system" | "light" | "dark" }) {
  return (
    <div aria-hidden="true" style={{
      "width": "100%",
      "height": "100%",
      "borderRadius": "6px",
      "overflow": "hidden",
      "display": "flex",
      "border": "1px solid var(--border-subtle)",
      "boxSizing": "border-box"
    } as CSSProperties}>
      {kind === "system" ? (
        <>
          <ThemeModeMiniPane dark={false} compact />
          <div style={{ "width": "1px", "flex": "none", "background": "var(--border-strong)" } as CSSProperties} />
          <ThemeModeMiniPane dark={true} compact />
        </>
      ) : (
        <ThemeModeMiniPane dark={kind === "dark"} />
      )}
    </div>
  )
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function parseHex6ToHsv(hex: string): { h: number; s: number; v: number } {
  const cleaned = hex.replace(/^#/u, "").slice(0, 6)
  if (!/^[0-9a-fA-F]{6}$/u.test(cleaned)) return { h: 0, s: 0, v: 0 }
  const r = Number.parseInt(cleaned.slice(0, 2), 16) / 255
  const g = Number.parseInt(cleaned.slice(2, 4), 16) / 255
  const b = Number.parseInt(cleaned.slice(4, 6), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  const s = max === 0 ? 0 : d / max
  let h = 0
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d + 6) % 6)
    else if (max === g) h = 60 * ((b - r) / d + 2)
    else h = 60 * ((r - g) / d + 4)
  }
  return { h, s, v: max }
}

function formatHsvToHex6(h: number, s: number, v: number): string {
  const hue = ((h % 360) + 360) % 360
  const sat = clamp01(s)
  const val = clamp01(v)
  const c = val * sat
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1))
  const m = val - c
  let r1 = 0, g1 = 0, b1 = 0
  if (hue < 60) { r1 = c; g1 = x }
  else if (hue < 120) { r1 = x; g1 = c }
  else if (hue < 180) { g1 = c; b1 = x }
  else if (hue < 240) { g1 = x; b1 = c }
  else if (hue < 300) { r1 = x; b1 = c }
  else { r1 = c; b1 = x }
  const toByte = (ch: number) => Math.round(clamp01(ch + m) * 255).toString(16).padStart(2, "0").toUpperCase()
  return `#${toByte(r1)}${toByte(g1)}${toByte(b1)}`
}

function ThemeHsvColorPopover({
  pickerHex,
  ariaLabel,
  svLabel,
  hueLabel,
  onClose,
  onPreviewHex,
  onCommitHex,
}: {
  pickerHex?: string
  ariaLabel?: string
  svLabel: string
  hueLabel: string
  onClose?: () => void
  onPreviewHex?: (hex: string) => void
  onCommitHex?: (hex: string) => void
}) {
  const initialHex = (pickerHex ?? "#000000").toUpperCase()
  const [hsv, setHsv] = useState(() => parseHex6ToHsv(initialHex))
  const lastEmittedHex = useRef(initialHex)
  const svDragging = useRef(false)
  const hueDragging = useRef(false)

  useEffect(() => {
    const incoming = (pickerHex ?? "#000000").toUpperCase()
    if (incoming === lastEmittedHex.current) return
    lastEmittedHex.current = incoming
    const parsed = parseHex6ToHsv(incoming)
    setHsv((prev) => ({
      h: parsed.s === 0 || parsed.v === 0 ? prev.h : parsed.h,
      s: parsed.s,
      v: parsed.v,
    }))
  }, [pickerHex])

  const emit = (next: { h: number; s: number; v: number }, commit: boolean) => {
    const hex = formatHsvToHex6(next.h, next.s, next.v)
    lastEmittedHex.current = hex
    setHsv(next)
    if (commit) onCommitHex?.(hex)
    else if (onPreviewHex) onPreviewHex(hex)
    else onCommitHex?.(hex)
  }

  const readSvFromPointer = (target: HTMLElement, clientX: number, clientY: number) => {
    const rect = target.getBoundingClientRect()
    const s = rect.width > 0 ? clamp01((clientX - rect.left) / rect.width) : hsv.s
    const v = rect.height > 0 ? clamp01(1 - (clientY - rect.top) / rect.height) : hsv.v
    return { h: hsv.h, s, v }
  }

  const readHueFromPointer = (target: HTMLElement, clientX: number) => {
    const rect = target.getBoundingClientRect()
    const ratio = rect.width > 0 ? clamp01((clientX - rect.left) / rect.width) : hsv.h / 360
    return { h: ratio * 360, s: hsv.s, v: hsv.v }
  }

  const activeHex = formatHsvToHex6(hsv.h, hsv.s, hsv.v)

  return (
    <AnchoredPopup
      align="end"
      onDismiss={onClose}
      role="dialog"
      aria-label={ariaLabel}
      style={{
        "position": "absolute",
        "right": "0",
        "top": "calc(100% + 6px)",
        "width": "216px",
        "background": "var(--surface-elevated)",
        "borderRadius": "14px",
        "border": "1px solid var(--border-subtle)",
        "boxShadow": "var(--shadow-float)",
        "padding": "5px",
        "zIndex": "98",
        "overflow": "visible"
      } as CSSProperties}
    >
      <div style={{
        "borderRadius": "10px",
        "overflow": "hidden",
        "display": "flex",
        "flexDirection": "column",
        "userSelect": "none"
      } as CSSProperties}>
        <div
          role="slider"
          tabIndex={0}
          aria-label={svLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(hsv.v * 100)}
          aria-valuetext={`${Math.round(hsv.s * 100)}% / ${Math.round(hsv.v * 100)}%`}
          data-hbs-hsv-sv=""
          className="hbs-theme-hsv-pad"
          onPointerDown={(event) => {
            svDragging.current = true
            event.currentTarget.setPointerCapture?.(event.pointerId)
            emit(readSvFromPointer(event.currentTarget, event.clientX, event.clientY), false)
          }}
          onPointerMove={(event) => {
            if (!svDragging.current) return
            emit(readSvFromPointer(event.currentTarget, event.clientX, event.clientY), false)
          }}
          onPointerUp={(event) => {
            if (!svDragging.current) return
            svDragging.current = false
            emit(readSvFromPointer(event.currentTarget, event.clientX, event.clientY), true)
          }}
          onPointerCancel={() => {
            if (!svDragging.current) return
            svDragging.current = false
            onCommitHex?.(lastEmittedHex.current)
          }}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 0.1 : 0.05
            if (event.key === "ArrowLeft") { event.preventDefault(); emit({ ...hsv, s: clamp01(hsv.s - step) }, true) }
            else if (event.key === "ArrowRight") { event.preventDefault(); emit({ ...hsv, s: clamp01(hsv.s + step) }, true) }
            else if (event.key === "ArrowUp") { event.preventDefault(); emit({ ...hsv, v: clamp01(hsv.v + step) }, true) }
            else if (event.key === "ArrowDown") { event.preventDefault(); emit({ ...hsv, v: clamp01(hsv.v - step) }, true) }
          }}
          style={{
            "position": "relative",
            "width": "100%",
            "height": "166px",
            "backgroundColor": `hsl(${hsv.h}, 100%, 50%)`,
            "backgroundImage": "linear-gradient(to bottom, transparent, #000000), linear-gradient(to right, #FFFFFF, transparent)",
            "cursor": "crosshair",
            "touchAction": "none",
            "forcedColorAdjust": "none"
          } as CSSProperties}
        >
          <span aria-hidden="true" style={{
            "position": "absolute",
            "left": `${hsv.s * 100}%`,
            "top": `${(1 - hsv.v) * 100}%`,
            "width": "22px",
            "height": "22px",
            "borderRadius": "50%",
            "border": "2.5px solid #FFFFFF",
            "boxShadow": "0 1px 4px rgba(0,0,0,0.45)",
            "background": activeHex,
            "transform": "translate(-50%, -50%)",
            "boxSizing": "border-box",
            "pointerEvents": "none"
          } as CSSProperties} />
        </div>
        <div
          role="slider"
          tabIndex={0}
          aria-label={hueLabel}
          aria-valuemin={0}
          aria-valuemax={360}
          aria-valuenow={Math.round(hsv.h)}
          data-hbs-hsv-hue=""
          className="hbs-theme-hsv-hue"
          onPointerDown={(event) => {
            hueDragging.current = true
            event.currentTarget.setPointerCapture?.(event.pointerId)
            emit(readHueFromPointer(event.currentTarget, event.clientX), false)
          }}
          onPointerMove={(event) => {
            if (!hueDragging.current) return
            emit(readHueFromPointer(event.currentTarget, event.clientX), false)
          }}
          onPointerUp={(event) => {
            if (!hueDragging.current) return
            hueDragging.current = false
            emit(readHueFromPointer(event.currentTarget, event.clientX), true)
          }}
          onPointerCancel={() => {
            if (!hueDragging.current) return
            hueDragging.current = false
            onCommitHex?.(lastEmittedHex.current)
          }}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 15 : 5
            if (event.key === "ArrowLeft") { event.preventDefault(); emit({ ...hsv, h: ((hsv.h - step) + 360) % 360 }, true) }
            else if (event.key === "ArrowRight") { event.preventDefault(); emit({ ...hsv, h: (hsv.h + step) % 360 }, true) }
          }}
          style={{
            "position": "relative",
            "width": "100%",
            "height": "22px",
            "background": "linear-gradient(to right, #FF0000 0%, #FFFF00 17%, #00FF00 33%, #00FFFF 50%, #0000FF 67%, #FF00FF 83%, #FF0000 100%)",
            "cursor": "ew-resize",
            "touchAction": "none",
            "forcedColorAdjust": "none"
          } as CSSProperties}
        >
          <span aria-hidden="true" style={{
            "position": "absolute",
            "left": `${(hsv.h / 360) * 100}%`,
            "top": "50%",
            "width": "22px",
            "height": "22px",
            "borderRadius": "50%",
            "border": "2.5px solid #FFFFFF",
            "boxShadow": "0 1px 4px rgba(0,0,0,0.45)",
            "background": `hsl(${hsv.h}, 100%, 50%)`,
            "transform": "translate(-50%, -50%)",
            "boxSizing": "border-box",
            "pointerEvents": "none"
          } as CSSProperties} />
        </div>
      </div>
    </AnchoredPopup>
  )
}

function ThemeColorPillControl({
  inputLabel,
  pickerLabel,
  swatchColor,
  pickerHex,
  dval,
  ph,
  inputW,
  locked,
  pickerOpen,
  pickerToggle,
  pickerClose,
  previewHex,
  commitHex,
  input,
  blur,
  keyDown,
  svLabel,
  hueLabel,
}: {
  inputLabel?: string
  pickerLabel?: string
  swatchColor?: string
  pickerHex?: string
  dval?: string
  ph?: string
  inputW?: string
  locked?: boolean
  pickerOpen?: boolean
  pickerToggle?: React.EventHandler<React.SyntheticEvent<HTMLElement>>
  pickerClose?: () => void
  previewHex?: (hex: string) => void
  commitHex?: (hex: string) => void
  input?: React.ChangeEventHandler<HTMLInputElement>
  blur?: React.FocusEventHandler<HTMLInputElement>
  keyDown?: React.KeyboardEventHandler<HTMLInputElement>
  svLabel: string
  hueLabel: string
}) {
  return (
    <div style={{ "position": "relative", "flex": "none" } as CSSProperties}>
      <div className="hbs-theme-color-pill" style={{
        "height": "30px",
        "padding": "0 10px 0 4px",
        "borderRadius": "999px",
        "background": "var(--surface-2)",
        "border": "1px solid var(--border-subtle)",
        "display": "inline-flex",
        "alignItems": "center",
        "gap": "5px",
        "boxSizing": "border-box"
      } as CSSProperties}>
        <button
          type="button"
          aria-label={pickerLabel}
          aria-haspopup="dialog"
          aria-expanded={Boolean(pickerOpen)}
          onClick={pickerToggle}
          disabled={locked}
          className="hbs-theme-color-swatch"
          style={{
            "position": "relative",
            "width": "24px",
            "height": "24px",
            "borderRadius": "50%",
            "display": "inline-flex",
            "alignItems": "center",
            "justifyContent": "center",
            "flex": "none",
            "cursor": locked ? "default" : "pointer",
            "background": "transparent",
            "padding": "0",
            "border": "0"
          } as CSSProperties}
        >
          <span className="hbs-theme-color-dot" style={{
            "width": "16px",
            "height": "16px",
            "borderRadius": "50%",
            "background": swatchColor ?? "var(--accent)",
            "border": "1px solid var(--border-strong)",
            "boxSizing": "border-box",
            "pointerEvents": "none",
            "forcedColorAdjust": "none"
          } as CSSProperties} />
        </button>
        <input
          aria-label={inputLabel}
          placeholder={ph}
          value={dval ?? ""}
          onChange={input}
          onBlur={blur}
          onKeyDown={keyDown}
          disabled={locked}
          style={{
            "width": inputW ?? "74px",
            "height": "26px",
            "background": "transparent",
            "border": "0",
            "outline": "none",
            "padding": "0",
            "fontSize": "12px",
            "color": "var(--text-primary)",
            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
          } as CSSProperties}
        />
      </div>
      {Boolean(pickerOpen) && (
        <ThemeHsvColorPopover
          pickerHex={pickerHex}
          ariaLabel={pickerLabel}
          svLabel={svLabel}
          hueLabel={hueLabel}
          onClose={pickerClose}
          onPreviewHex={previewHex}
          onCommitHex={commitHex}
        />
      )}
    </div>
  )
}

function ThemeColorOverrideRow({
  row,
  isLast,
  svLabel,
  hueLabel,
}: {
  row: ThemeColorRowItem
  isLast: boolean
  svLabel: string
  hueLabel: string
}) {
  return (
    <div data-setting-key={row?.settingKey} tabIndex={row?.settingKey ? -1 : undefined} aria-label={row?.settingKey && typeof row.label === "string" ? row.label : undefined} style={{
      "display": "flex",
      "flexWrap": "wrap",
      "alignItems": "center",
      "gap": "12px",
      "padding": "9px 16px",
      "minHeight": "46px",
      "borderBottom": isLast ? "none" : "1px solid var(--border-subtle)"
    } as CSSProperties}>
      <div style={{
        "flex": "1 1 160px",
        "minWidth": "0",
        "display": "flex",
        "flexDirection": "column",
        "gap": "2px"
      } as CSSProperties}>
        <span style={{
          "fontSize": "12.5px",
          "color": "var(--text-primary)"
        } as CSSProperties}>
          {row?.label}
        </span>
        {Boolean(row?.desc) && (
          <span style={{
            "fontSize": "11px",
            "color": "var(--text-tertiary)",
            "lineHeight": "1.45"
          } as CSSProperties}>
            {row?.desc}
          </span>
        )}
      </div>
      <div style={{
        "flex": "none",
        "display": "flex",
        "alignItems": "center",
        "gap": "8px"
      } as CSSProperties}>
        {Boolean(row?.overridden && row?.resetClick) && (
          <button type="button" onClick={row?.resetClick} className="hbs-configuration-47" style={{
            "display": "inline-flex",
            "alignItems": "center",
            "minHeight": "24px",
            "padding": "0 4px",
            "fontSize": "11.5px",
            "color": "var(--accent)",
            "cursor": "pointer",
            "whiteSpace": "nowrap"
          } as CSSProperties}>
            {row?.resetLabel}
          </button>
        )}
        <ThemeColorPillControl
          inputLabel={typeof row?.label === "string" ? row.label : undefined}
          pickerLabel={row?.pickerLabel}
          swatchColor={row?.swatchColor}
          pickerHex={row?.pickerHex}
          dval={row?.dval}
          ph={row?.ph}
          inputW={row?.inputW}
          locked={row?.locked}
          pickerOpen={row?.pickerOpen}
          pickerToggle={row?.pickerToggle}
          pickerClose={row?.pickerClose}
          previewHex={row?.previewHex}
          commitHex={row?.commitHex}
          input={row?.input}
          blur={row?.blur}
          keyDown={row?.keyDown}
          svLabel={svLabel}
          hueLabel={hueLabel}
        />
      </div>
    </div>
  )
}

type ThemePillSelectItem = NonNullable<NonNullable<NonNullable<ConfigurationTemplateValues["v"]>["setBlocks"]>[number]["rows"]>[number] extends { pillSelects?: readonly (infer P)[] } ? P : never

function ThemeCapsuleDropdown({ pill }: { pill: ThemePillSelectItem }) {
  return (
    <div style={{ "position": "relative", "flex": "none" } as CSSProperties}>
      <button
        type="button"
        aria-label={pill?.ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={Boolean(pill?.open)}
        onClick={pill?.toggle}
        className="hbs-theme-select-btn"
        style={{
          "height": "28px",
          "maxWidth": pill?.maxWidth ?? "220px",
          "minWidth": pill?.minWidth,
          "padding": "0 9px 0 11px",
          "borderRadius": "999px",
          "background": "var(--surface-2)",
          "border": "1px solid var(--border-subtle)",
          "display": "inline-flex",
          "alignItems": "center",
          "gap": "6px",
          "cursor": "pointer",
          "fontSize": "12px",
          "color": "var(--text-primary)",
          "whiteSpace": "nowrap",
          "boxSizing": "border-box"
        } as CSSProperties}
      >
        <span style={{
          "flex": "1",
          "minWidth": "0",
          "overflow": "hidden",
          "textOverflow": "ellipsis",
          "textAlign": "left"
        } as CSSProperties}>
          {pill?.valueLabel}
        </span>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ "flex": "none" } as CSSProperties}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {Boolean(pill?.open) && (
        <AnchoredPopup align="end" onDismiss={pill?.close} role="listbox" aria-label={pill?.ariaLabel} style={{
          "position": "absolute",
          "right": "0",
          "top": "calc(100% + 5px)",
          "minWidth": pill?.topOption ? "224px" : "152px",
          "maxHeight": "284px",
          "overflowY": "auto",
          "background": "var(--surface-elevated)",
          "borderRadius": "10px",
          "border": "1px solid var(--border-subtle)",
          "boxShadow": "var(--shadow-pop)",
          "padding": "4px",
          "zIndex": "95"
        } as CSSProperties}>
          {pill?.topOption && (
            <div style={{
              "paddingBottom": (pill?.options?.length ?? 0) > 0 ? "4px" : "0",
              "marginBottom": (pill?.options?.length ?? 0) > 0 ? "4px" : "0",
              "borderBottom": (pill?.options?.length ?? 0) > 0 ? "1px solid var(--border-subtle)" : "none"
            } as CSSProperties}>
              <button
                type="button"
                role="option"
                aria-selected={Boolean(pill.topOption.active)}
                onClick={pill.topOption.pick}
                className="hbs-configuration-40"
                style={{
                  "width": "100%",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "8px",
                  "height": "30px",
                  "padding": "0 9px",
                  "borderRadius": "7px",
                  "cursor": "pointer",
                  "fontSize": "12px",
                  "fontWeight": pill.topOption.active ? "500" : "400",
                  "color": "var(--text-primary)",
                  "background": pill.topOption.active ? "var(--selected)" : "transparent",
                  "textAlign": "left",
                  "whiteSpace": "nowrap",
                  "boxSizing": "border-box"
                } as CSSProperties}
              >
                <span style={{ "flex": "1", "minWidth": "0", "textAlign": "left" } as CSSProperties}>
                  {pill.topOption.label}
                </span>
                {Boolean(pill.topOption.active) && (
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ "flex": "none" } as CSSProperties}>
                    <path d="M20 6 9 17l-5-5" />
                  </svg>
                )}
              </button>
            </div>
          )}
          {(pill?.options ?? []).map((opt, optIdx) => (
            <button
              key={opt?.id ?? optIdx}
              type="button"
              role="option"
              aria-selected={Boolean(opt?.active)}
              onClick={opt?.pick}
              className="hbs-configuration-40"
              style={{
                "width": "100%",
                "display": "flex",
                "alignItems": "center",
                "gap": "8px",
                "height": "30px",
                "padding": "0 9px",
                "borderRadius": "7px",
                "cursor": "pointer",
                "fontSize": "12px",
                "fontWeight": opt?.active ? "500" : "400",
                "color": "var(--text-primary)",
                "background": opt?.active ? "var(--selected)" : "transparent",
                "textAlign": "left",
                "whiteSpace": "nowrap",
                "boxSizing": "border-box"
              } as CSSProperties}
            >
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "textAlign": "left",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "fontFamily": opt?.fontFamily ? `${JSON.stringify(opt.fontFamily)}, var(--font-family)` : undefined
              } as CSSProperties}>
                {opt?.label}
              </span>
              {Boolean(opt?.active) && (
                <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ "flex": "none" } as CSSProperties}>
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              )}
            </button>
          ))}
        </AnchoredPopup>
      )}
    </div>
  )
}

export function ConfigurationTemplate({
  values,
  slots = {}
}: {
  values: ConfigurationTemplateValues;
  slots?: ConfigurationTemplateSlots;
}) {
  const uiText = usePrototypeText()
  const { t } = useI18n();
  const edModal = usePrototypeModalFocus(Boolean(values.v?.edShow));
  const libModal = usePrototypeModalFocus(Boolean(values.v?.libOpen));
  const asmModal = usePrototypeModalFocus(Boolean(values.v?.asmOpen));
  const subModal = usePrototypeModalFocus(Boolean(values.v?.subOpen));
  const apiModal = usePrototypeModalFocus(Boolean(values.v?.apiOpen));
  const cliModal = usePrototypeModalFocus(Boolean(values.v?.cliOpen));
  const hasExplicitThemeFooter = (values.v?.setBlocks ?? []).some((block) => Boolean(block?.isThemeFooter));
  const renderThemeFooter = () => (
    Boolean(values.v?.themeAdvToggle || values.v?.themeResetClick) ? (
      <div style={{
        "display": "flex",
        "alignItems": "center",
        "justifyContent": "space-between",
        "gap": "12px",
        "padding": "2px 4px 0"
      } as CSSProperties}>
        {values.v?.themeAdvToggle ? (
          <button
            type="button"
            aria-expanded={Boolean(values.v?.themeAdvOpen)}
            onClick={values.v?.themeAdvToggle}
            className="hbs-theme-adv-btn"
            style={{
              "display": "inline-flex",
              "alignItems": "center",
              "gap": "4px",
              "minHeight": "26px",
              "padding": "0 2px",
              "fontSize": "12px",
              "color": "var(--text-tertiary)",
              "cursor": "pointer",
              "whiteSpace": "nowrap"
            } as CSSProperties}
          >
            <span>{uiText("高级")}</span>
            {!values.v?.themeAdvOpen && Boolean((values.v?.themeAdvCount ?? 0) > 0) && (
              <span aria-hidden="true" style={{
                "width": "5px",
                "height": "5px",
                "borderRadius": "50%",
                "background": "var(--accent)",
                "flex": "none"
              } as CSSProperties} />
            )}
            <svg
              aria-hidden="true"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="hbs-theme-adv-chev"
              style={{
                "flex": "none",
                "transform": values.v?.themeAdvOpen ? "rotate(90deg)" : "rotate(0deg)"
              } as CSSProperties}
            >
              <path d="m9 18 6-6-6-6" />
            </svg>
          </button>
        ) : <span />}
        {values.v?.themeResetClick && (
          <button
            type="button"
            onClick={values.v?.themeResetClick}
            className="hbs-theme-reset-btn"
            style={{
              "display": "inline-flex",
              "alignItems": "center",
              "minHeight": "26px",
              "padding": "0 2px",
              "fontSize": "12px",
              "color": values.v?.themeHasCustom ? "var(--text-secondary)" : "var(--text-tertiary)",
              "cursor": "pointer",
              "whiteSpace": "nowrap"
            } as CSSProperties}
          >
            {uiText("重置为默认设置")}
          </button>
        )}
      </div>
    ) : null
  );
  return <>
    {/* 与母版的出入（G13 重转，2026-09-16）：这张模板是手维护态。母版 R1 / R2 / T7 / U 之后的三处通用小段（页面副标题 setSub、
        块下说明 plainNote、无密钥文案 apiKeysEmptyText）照母版补上；订阅登录的「管理」阶段、一页式添加服务商（供应商下拉 + 名称 + 地址）
        是真前端先落、值名自成一套（sub* / api* / add*），与母版同功能不同绑定；「搜索服务设置」拆成 SearchServiceDialogTemplate，
        且按 Host 只存一把密钥做成单密钥（C2 待母版跟）；母版里 setSub / plainNote / apiKeysEmptyText 三个值脚本也没喂。 */}
    <div style={{
      "height": "100%",
      "minWidth": "0",
      "minHeight": "0",
      "display": "flex",
      "flexDirection": "column"
    } as CSSProperties}>
      {Boolean(values.v?.isFormView) && <>
        <div data-screen-label={values.v?.formTopbarLabel} className={values.v?.formTopbarActions ? 'hbs-form-topbar-with-actions' : undefined} style={{
          "height": values.v?.formTopbarActions ? undefined : "44px",
          "flex": "none",
          "display": "flex",
          "alignItems": "center",
          "gap": "8px",
          "padding": "0 14px",
          "borderBottom": "1px solid var(--border-subtle)"
        } as CSSProperties}>
          {Boolean(values.v?.isAgent) && <>
            <div style={{
              "flex": "none",
              "position": "relative",
              "display": "flex",
              "alignItems": "center",
              "gap": "6px"
            } as CSSProperties}>
              <button type="button" aria-label={uiText("切换配置作用域")} aria-expanded={values.v?.scopeMenuOpen as React.AriaAttributes["aria-expanded"]} onClick={values.v?.toggleScopeMenu} className={["hbs-configuration-1"].filter(Boolean).join(' ')} style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "5px",
                "height": "26px",
                "padding": "0 7px",
                "marginLeft": "-7px",
                "borderRadius": "7px",
                "cursor": "pointer"
              } as CSSProperties}>
                <span style={{
                  "fontSize": "13px",
                  "fontWeight": "600",
                  "color": "var(--text-primary)",
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {values.v?.scopeLabel}
                </span>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                  "flex": "none"
                } as CSSProperties}>
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
              <span style={{
                "fontSize": "13px",
                "color": "var(--text-faint)"
              } as CSSProperties}>
                {"·"}
              </span>
              <span style={{
                "fontSize": "13px",
                "fontWeight": "600",
                "color": "var(--text-primary)",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {values.v?.agTabName}
              </span>
              {Boolean(values.v?.scopeMenuOpen) && <>
                <AnchoredPopup onDismiss={values.v?.closeScopeMenu} style={{
                  "position": "absolute",
                  "left": "-7px",
                  "top": "32px",
                  "minWidth": "216px",
                  "background": "var(--surface-elevated)",
                  "borderRadius": "10px",
                  "border": "1px solid var(--border-subtle)",
                  "boxShadow": "var(--shadow-pop)",
                  "padding": "5px",
                  "zIndex": "95"
                } as CSSProperties}>
                  {(values.v?.scopeOptions ?? []).map((so, index0) => <Fragment key={index0}>
                    <button type="button" role="option" aria-selected={so?.on as React.AriaAttributes["aria-selected"]} onClick={so?.click} className={["hbs-configuration-2"].filter(Boolean).join(' ')} style={{
                      "width": "100%",
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "8px",
                      "height": "29px",
                      "padding": "0 9px",
                      "borderRadius": "7px",
                      "cursor": "pointer",
                      "fontSize": "12.5px",
                      "color": so?.color,
                      "textAlign": "left",
                      "whiteSpace": "nowrap"
                    } as CSSProperties}>
                      <span style={{
                        "flex": "1",
                        "textAlign": "left"
                      } as CSSProperties}>
                        {so?.name}
                      </span>
                      {Boolean(so?.on) && <>
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{
                          "flex": "none"
                        } as CSSProperties}>
                          <path d="M20 6 9 17l-5-5" />
                        </svg>
                      </>}
                    </button>
                    {Boolean(so?.divider) && <>
                      <div style={{
                        "height": "1px",
                        "background": "var(--border-subtle)",
                        "margin": "5px 6px"
                      } as CSSProperties} />
                    </>}
                  </Fragment>)}
                </AnchoredPopup>
              </>}
            </div>
          </>}
          {Boolean(values.v?.isSettings) && <>
            <span style={{
              "fontSize": "13px",
              "fontWeight": "600",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {values.v?.setTitle}
            </span>
          </>}
          <div style={{
            "flex": "1"
          } as CSSProperties} />
          {values.v?.formTopbarActions}
          {Boolean(values.v?.askResetPage) && (
            <div style={{
              "position": "relative",
              "flex": "none"
            } as CSSProperties}>
              <button type="button" aria-label={uiText("更多")} data-hbs-tooltip={uiText("更多")} aria-expanded={Boolean(values.v?.setMenuOpen)} onClick={values.v?.toggleSetMenu} className={["hbs-configuration-3"].filter(Boolean).join(' ')} style={{
                "width": "28px",
                "height": "28px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "cursor": "pointer",
                "color": "var(--text-tertiary)",
                "background": values.v?.setMenuBg
              } as CSSProperties}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                  <circle cx="12" cy="12" r="1" />
                  <circle cx="19" cy="12" r="1" />
                  <circle cx="5" cy="12" r="1" />
                </svg>
              </button>
              {Boolean(values.v?.setMenuOpen) && <>
                <AnchoredPopup onDismiss={values.v?.closeSetMenu} style={{
                  "position": "absolute",
                  "right": "0",
                  "top": "32px",
                  "width": "184px",
                  "background": "var(--surface-elevated)",
                  "borderRadius": "10px",
                  "border": "1px solid var(--border-subtle)",
                  "boxShadow": "var(--shadow-pop)",
                  "padding": "5px",
                  "zIndex": "95"
                } as CSSProperties}>
                  <button type="button" onClick={values.v?.askResetPage} className={["hbs-configuration-4"].filter(Boolean).join(' ')} style={{
                    "width": "100%",
                    "display": "flex",
                    "alignItems": "center",
                    "height": "30px",
                    "padding": "0 9px",
                    "borderRadius": "7px",
                    "cursor": "pointer",
                    "fontSize": "12.5px",
                    "color": "var(--text-primary)",
                    "textAlign": "left",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {values.v?.setResetLabel}
                  </button>
                </AnchoredPopup>
              </>}
            </div>
          )}
        </div>
        <div style={{
          "flex": "1",
          "overflowY": "auto",
          "minHeight": "0"
        } as CSSProperties}>
          {Boolean(values.v?.setSearching) && <>
            <div style={{
              "maxWidth": "760px",
              "margin": "0 auto",
              "padding": "14px 24px 40px"
            } as CSSProperties}>
              {(values.v?.setResults ?? []).map((rs, index1) => <Fragment key={index1}>
                <button type="button" onClick={rs?.click} className={["hbs-configuration-7"].filter(Boolean).join(' ')} style={{
                  "width": "100%",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "12px",
                  "height": "40px",
                  "padding": "0 8px",
                  "borderRadius": "7px",
                  "cursor": "pointer",
                  "textAlign": "left",
                  "borderBottom": "1px solid var(--border-subtle)"
                } as CSSProperties}>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap",
                    "fontSize": "12.5px",
                    "color": "var(--text-primary)"
                  } as CSSProperties}>
                    {rs?.name}
                  </span>
                  <span style={{
                    "flex": "none",
                    "fontSize": "11.5px",
                    "color": "var(--text-faint)"
                  } as CSSProperties}>
                    {rs?.cat}
                  </span>
                </button>
              </Fragment>)}
              {Boolean(values.v?.setNoResult) && <>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "justifyContent": "center",
                  "height": "240px",
                  "fontSize": "12.5px",
                  "color": "var(--text-faint)"
                } as CSSProperties}>
                  {uiText("没有匹配的设置项")}
                </div>
              </>}
            </div>
          </>}
          {Boolean(values.v?.setShowBody) && <>
            <div style={{
              "maxWidth": values.v?.formBodyMax,
              "margin": "0 auto",
              "padding": "24px 24px 44px",
              "display": "flex",
              "flexDirection": "column",
              "gap": "20px"
            } as CSSProperties}>
              {Boolean(values.v?.cfgDirty) && <>
                <div data-screen-label="配置外部修改横幅" style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "12px",
                  "minHeight": "40px",
                  "padding": "8px 12px",
                  "borderRadius": "10px",
                  "background": "var(--warning-soft)",
                  "border": "1px solid var(--border-subtle)"
                } as CSSProperties}>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "12px",
                    "lineHeight": "1.5",
                    "color": "var(--warning-text)",
                    "textWrap": "pretty"
                  } as CSSProperties}>
                    {values.v?.cfgDirtyText}
                  </span>
                  <button type="button" onClick={values.v?.cfgReload} className={["hbs-configuration-8"].filter(Boolean).join(' ')} style={{
                    "flex": "none",
                    "height": "26px",
                    "padding": "0 11px",
                    "borderRadius": "7px",
                    "display": "flex",
                    "alignItems": "center",
                    "cursor": "pointer",
                    "fontSize": "11.5px",
                    "fontWeight": "500",
                    "background": "var(--accent)",
                    "color": "var(--accent-contrast)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {uiText("重新加载")}
                  </button>
                  <button type="button" onClick={values.v?.cfgOverwrite} className={["hbs-configuration-9"].filter(Boolean).join(' ')} style={{
                    "flex": "none",
                    "height": "26px",
                    "padding": "0 11px",
                    "borderRadius": "7px",
                    "display": "flex",
                    "alignItems": "center",
                    "cursor": "pointer",
                    "fontSize": "11.5px",
                    "color": "var(--text-secondary)",
                    "border": "1px solid var(--border-strong)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {uiText("用界面的值覆盖")}
                  </button>
                </div>
              </>}
              {Boolean(values.v?.setHasSub) && <>
                <div style={{
                  "fontSize": "12px",
                  "lineHeight": "1.6",
                  "color": "var(--text-tertiary)",
                  "padding": "0 2px",
                  "margin": "-6px 0 -4px",
                  "textWrap": "pretty"
                } as CSSProperties}>
                  {values.v?.setSub}
                </div>
              </>}
              {(values.v?.setBlocks ?? []).map((b, index2) => <Fragment key={index2}>
                <div style={b?.compactTop ? { "marginTop": "-10px" } as CSSProperties : undefined}>
                  {b?.content}
                  {Boolean(b?.hasTitle) && <>
                    <div style={{
                      "display": "flex",
                      "alignItems": "baseline",
                      "gap": "12px",
                      "padding": "0 2px",
                      "marginBottom": "8px"
                    } as CSSProperties}>
                      <span style={{
                        "flex": "1",
                        "minWidth": "0",
                        "fontSize": "11px",
                        "fontWeight": "500",
                        "color": "var(--text-tertiary)"
                      } as CSSProperties}>
                        {b?.title}
                      </span>
                      {Boolean(b?.hasTitleMeta) && <>
                        <span style={{
                          "flex": "none",
                          "fontSize": "11px",
                          "color": "var(--text-faint)",
                          "whiteSpace": "nowrap",
                          "fontVariantNumeric": "tabular-nums"
                        } as CSSProperties}>
                          {b?.titleMeta}
                        </span>
                      </>}
                      {Boolean(b?.hasTitleInh) && <>
                        <span style={{
                          "flex": "none",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "5px",
                          "fontSize": "11.5px",
                          "color": b?.inhColor,
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {Boolean(b?.inhOvr) && <>
                            <span style={{
                              "flex": "none",
                              "width": "4px",
                              "height": "4px",
                              "borderRadius": "50%",
                              "background": "var(--accent)"
                            } as CSSProperties} />
                          </>}
                          <span>
                            {b?.inhText}
                          </span>
                        </span>
                      </>}
                      {Boolean(b?.hasTitleAct) && <>
                        <button type="button" onClick={b?.titleActClick} className={["hbs-configuration-10"].filter(Boolean).join(' ')} style={{
                          "display": "inline-block",
                          "flex": "none",
                          "fontSize": "11.5px",
                          "color": "var(--accent)",
                          "cursor": "pointer",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {b?.titleAct}
                        </button>
                      </>}
                      {Boolean(b?.hasCfgOut) && <>
                        <button type="button" onClick={b?.cfgClick} data-hbs-tooltip={uiText("界面是文件的视图，不是文件的替代品")} className={["hbs-configuration-11"].filter(Boolean).join(' ')} style={{
                          "display": "inline-block",
                          "flex": "none",
                          "fontSize": "11.5px",
                          "color": "var(--text-tertiary)",
                          "cursor": "pointer",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {uiText("打开配置文件 ↗")}
                        </button>
                      </>}
                    </div>
                  </>}
                  {Boolean(b?.isInit) && <>
                    <div>
                      {b?.initBarPct !== '' && <div style={{
                        "height": "6px",
                        "borderRadius": "3px",
                        "background": "var(--surface-2)",
                        "overflow": "hidden",
                        "margin": "0 2px 5px"
                      } as CSSProperties}>
                        <div style={{
                          "height": "100%",
                          "borderRadius": "3px",
                          "background": "var(--accent)",
                          "width": b?.initBarPct ?? b?.initPct
                        } as CSSProperties} />
                      </div>}
                      {Boolean(b?.initPct) && <div style={{
                        "fontSize": "11px",
                        "color": "var(--text-faint)",
                        "padding": "0 2px 9px",
                        "fontVariantNumeric": "tabular-nums"
                      } as CSSProperties}>
                        {b?.initPct}
                      </div>}
                      {(b?.initRows ?? []).map((ir, index3) => <Fragment key={index3}>
                        <div style={{
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "11px",
                          "minHeight": "42px",
                          "padding": "8px 4px",
                          "borderBottom": "1px solid var(--border-subtle)",
                          "flexWrap": "wrap"
                        } as CSSProperties}>
                          <span title={typeof ir?.name === 'string' ? ir.name : undefined} style={{
                            "flex": "none",
                            "maxWidth": "250px",
                            "fontSize": "12.5px",
                            "color": "var(--text-primary)",
                            "fontFamily": ir?.font,
                            "whiteSpace": "nowrap",
                            "overflow": "hidden",
                            "textOverflow": "ellipsis"
                          } as CSSProperties}>
                            {ir?.name}
                          </span>
                          <span style={{
                            "flex": "1",
                            "minWidth": "60px",
                            "fontSize": "11.5px",
                            "color": "var(--text-tertiary)",
                            "overflow": "hidden",
                            "textOverflow": "ellipsis",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {ir?.tag}
                          </span>
                          <span style={{
                            "flex": "none",
                            "width": "76px",
                            "textAlign": "right",
                            "fontSize": "11.5px",
                            "color": "var(--text-secondary)",
                            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                            "fontVariantNumeric": "tabular-nums"
                          } as CSSProperties}>
                            {ir?.tok}
                          </span>
                          <button type="button" aria-label={ir?.ariaLabel} disabled={ir?.disabled} onClick={ir?.click} className={["hbs-configuration-12"].filter(Boolean).join(' ')} style={{
                            "display": "inline-block",
                            "flex": "none",
                            "minWidth": "96px",
                            "marginLeft": "auto",
                            "textAlign": "right",
                            "fontSize": "11.5px",
                            "color": "var(--accent)",
                            "cursor": "pointer",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {ir?.link}
                          </button>
                        </div>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isPick) && <>
                    <div>
                      {(b?.picks ?? []).map((pk, index4) => <Fragment key={index4}>
                        <div onClick={(event) => {
                          if (pk?.lock || event.defaultPrevented) return
                          if (event.target instanceof Element && event.target.closest('button')) return
                          pk?.click?.(event)
                        }} style={{
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "10px",
                          "minHeight": pk?.minH,
                          "padding": "6px 4px",
                          "paddingLeft": pk?.pad,
                          "cursor": pk?.cursor,
                          "borderBottom": "1px solid var(--border-subtle)"
                        } as CSSProperties}>
                          <button type="button" role="checkbox" aria-checked={pk?.on as React.AriaAttributes["aria-checked"]} aria-label={pk?.name as React.AriaAttributes["aria-label"]} aria-disabled={pk?.lock as React.AriaAttributes["aria-disabled"]} tabIndex={pk?.tabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={pk?.why as React.ComponentProps<"button">["title"]} aria-description={pk?.why as React.ComponentProps<"button">["title"]} onClick={pk?.click} style={{
                            "flex": "none",
                            "width": "16px",
                            "height": "16px",
                            "borderRadius": "5px",
                            "display": "flex",
                            "alignItems": "center",
                            "justifyContent": "center",
                            "cursor": pk?.cursor,
                            "background": pk?.cBg,
                            "border": "1.5px solid " + (pk?.cBd ?? '')
                          } as CSSProperties}>
                            {Boolean(pk?.on) && <>
                              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="var(--accent-contrast)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M20 6 9 17l-5-5" />
                              </svg>
                            </>}
                          </button>
                          <span style={{
                            "flex": "1",
                            "minWidth": "0",
                            "fontSize": pk?.size,
                            "color": pk?.color,
                            "fontFamily": pk?.font,
                            "overflow": "hidden",
                            "textOverflow": "ellipsis",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {pk?.name}
                          </span>
                          <span style={{
                            "flex": "none",
                            "fontSize": "11px",
                            "color": "var(--text-faint)",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {pk?.meta}
                          </span>
                        </div>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isCaps) && <>
                    <div style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "16px",
                      "flexWrap": "wrap",
                      "padding": "8px 4px 10px",
                      "borderBottom": "1px solid var(--border-subtle)"
                    } as CSSProperties}>
                      {(b?.caps ?? []).map((cq, index5) => <Fragment key={index5}>
                        <span style={{
                          "flex": "none",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "6px",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          <span style={{
                            "fontSize": "12px",
                            "color": "var(--text-primary)"
                          } as CSSProperties}>
                            {cq?.name}
                          </span>
                          <span style={{
                            "fontSize": "12.5px",
                            "fontWeight": "600",
                            "color": cq?.c
                          } as CSSProperties}>
                            {cq?.mark}
                          </span>
                        </span>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isSegBar) && <>
                    <div>
                      <div style={{
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "12px",
                        "flexWrap": "wrap"
                      } as CSSProperties}>
                        <div style={{
                          "flex": "none",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "2px"
                        } as CSSProperties}>
                          {(b?.segs ?? []).map((sb, index8) => <Fragment key={index8}>
                            <button type="button" role="radio" aria-checked={sb?.on as React.AriaAttributes["aria-checked"]} onClick={sb?.click} className={["hbs-configuration-16"].filter(Boolean).join(' ')} style={{
                              "height": "26px",
                              "padding": "0 10px",
                              "borderRadius": "7px",
                              "display": "flex",
                              "alignItems": "center",
                              "cursor": "pointer",
                              "fontSize": "12px",
                              "fontWeight": sb?.weight,
                              "color": sb?.color,
                              "background": sb?.bg
                            } as CSSProperties}>
                              {sb?.name}
                            </button>
                          </Fragment>)}
                        </div>
                        <div style={{
                          "flex": "1",
                          "minWidth": "8px"
                        } as CSSProperties} />
                        {Boolean(b?.hasReadout) && <>
                          <span style={{
                            "flex": "none",
                            "fontSize": "11.5px",
                            "color": "var(--text-secondary)",
                            "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                            "fontVariantNumeric": "tabular-nums",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {b?.readout}
                          </span>
                        </>}
                      </div>
                      {Boolean(b?.hasSegCaption) && <>
                        <div style={{
                          "fontSize": "11.5px",
                          "color": "var(--text-tertiary)",
                          "padding": "9px 2px 0",
                          "lineHeight": "1.6",
                          "textWrap": "pretty"
                        } as CSSProperties}>
                          {b?.segCaption}
                        </div>
                      </>}
                    </div>
                  </>}
                  {Boolean(b?.isSkillFilter) && <>
                    <div style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "8px",
                      "flexWrap": "wrap",
                      "padding": "0 2px 10px 2px"
                    } as CSSProperties}>
                      <SearchField type="text" shellClassName="hbs-config-search hbs-config-skill-search" value={String(b?.filtQ ?? "")} onValueChange={value => b?.filtQInput?.(value)} placeholder={uiText("搜索技能")} aria-label={uiText("搜索技能")} />
                      <div data-pop="skfslot" style={{
                        "position": "relative",
                        "flex": "none"
                      } as CSSProperties}>
                        <button type="button" onClick={b?.slotClick} aria-expanded={b?.slotOpen as React.AriaAttributes["aria-expanded"]} className={["hbs-configuration-17"].filter(Boolean).join(' ')} style={{
                          "height": "26px",
                          "padding": "0 9px",
                          "borderRadius": "7px",
                          "border": "1px solid var(--border-subtle)",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "6px",
                          "cursor": "pointer",
                          "fontSize": "11.5px",
                          "color": "var(--text-secondary)",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          <span>
                            {b?.slotLabel}
                          </span>
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="m6 9 6 6 6-6" />
                          </svg>
                        </button>
                        {Boolean(b?.slotOpen) && <>
                          <AnchoredPopup onDismiss={b?.slotClose} role="menu" style={{
                            "position": "absolute",
                            "left": "0",
                            "top": "calc(100% + 5px)",
                            "minWidth": "200px",
                            "maxHeight": "280px",
                            "overflowY": "auto",
                            "background": "var(--surface-elevated)",
                            "border": "1px solid var(--border-subtle)",
                            "borderRadius": "10px",
                            "boxShadow": "var(--shadow-pop)",
                            "padding": "5px",
                            "zIndex": "40"
                          } as CSSProperties}>
                            {(b?.slotOptions ?? []).map((so, index9) => <Fragment key={index9}>
                              <button type="button" role="menuitem" onClick={so?.click} className={["hbs-configuration-18"].filter(Boolean).join(' ')} style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "7px",
                                "width": "100%",
                                "height": "28px",
                                "padding": "0 8px",
                                "borderRadius": "6px",
                                "cursor": "pointer",
                                "fontSize": "12px",
                                "color": so?.optColor
                              } as CSSProperties}>
                                {Boolean(so?.agent) && <>
                                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-label={uiText("给智能体的角色槽位")} style={{
                                    "flex": "none"
                                  } as CSSProperties}>
                                    <circle cx="12" cy="12" r="3" />
                                    <path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2" />
                                  </svg>
                                </>}
                                <span style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "textAlign": "left"
                                } as CSSProperties}>
                                  {so?.name}
                                </span>
                                <span style={{
                                  "flex": "none",
                                  "fontSize": "11px"
                                } as CSSProperties}>
                                  {so?.tick}
                                </span>
                              </button>
                            </Fragment>)}
                          </AnchoredPopup>
                        </>}
                      </div>
                      <div data-pop="skftag" style={{
                        "position": "relative",
                        "flex": "none"
                      } as CSSProperties}>
                        <button type="button" onClick={b?.catClick} aria-expanded={b?.catOpen as React.AriaAttributes["aria-expanded"]} className={["hbs-configuration-19"].filter(Boolean).join(' ')} style={{
                          "height": "26px",
                          "padding": "0 9px",
                          "borderRadius": "7px",
                          "border": "1px solid var(--border-subtle)",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "6px",
                          "cursor": "pointer",
                          "fontSize": "11.5px",
                          "color": "var(--text-secondary)",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          <span>
                            {b?.catLabel}
                          </span>
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="m6 9 6 6 6-6" />
                          </svg>
                        </button>
                        {Boolean(b?.catOpen) && <>
                          <AnchoredPopup onDismiss={b?.catClose} role="menu" style={{
                            "position": "absolute",
                            "left": "0",
                            "top": "calc(100% + 5px)",
                            "minWidth": "160px",
                            "background": "var(--surface-elevated)",
                            "border": "1px solid var(--border-subtle)",
                            "borderRadius": "10px",
                            "boxShadow": "var(--shadow-pop)",
                            "padding": "5px",
                            "zIndex": "40"
                          } as CSSProperties}>
                            {(b?.catOptions ?? []).map((co, index10) => <Fragment key={index10}>
                              <div>
                                {Boolean(co?.isPick) && <>
                                  <button type="button" role="menuitem" onClick={co?.click} className={["hbs-configuration-20"].filter(Boolean).join(' ')} style={{
                                    "display": "flex",
                                    "alignItems": "center",
                                    "gap": "8px",
                                    "width": "100%",
                                    "height": "28px",
                                    "padding": "0 8px",
                                    "borderRadius": "6px",
                                    "cursor": "pointer",
                                    "fontSize": "12px",
                                    "color": co?.optColor
                                  } as CSSProperties}>
                                    <span style={{
                                      "flex": "1",
                                      "minWidth": "0",
                                      "textAlign": "left"
                                    } as CSSProperties}>
                                      {co?.name}
                                    </span>
                                    <span style={{
                                      "flex": "none",
                                      "fontSize": "11px"
                                    } as CSSProperties}>
                                      {co?.tick}
                                    </span>
                                  </button>
                                </>}
                                {Boolean(co?.isMgr) && <>
                                  <button type="button" role="menuitem" onClick={co?.click} className={["hbs-configuration-21"].filter(Boolean).join(' ')} style={{
                                    "display": "flex",
                                    "alignItems": "center",
                                    "width": "100%",
                                    "height": "28px",
                                    "padding": "0 8px",
                                    "borderRadius": "6px",
                                    "cursor": "pointer",
                                    "fontSize": "11.5px",
                                    "color": "var(--accent)",
                                    "borderTop": "1px solid var(--border-subtle)",
                                    "marginTop": "4px"
                                  } as CSSProperties}>
                                    {co?.name}
                                  </button>
                                </>}
                              </div>
                            </Fragment>)}
                          </AnchoredPopup>
                        </>}
                      </div>
                      {Boolean(b?.hasFilterMeta) && <>
                        <span style={{
                          "flex": "none",
                          "fontSize": "11px",
                          "color": "var(--text-faint)"
                        } as CSSProperties}>
                          {b?.filterMeta}
                        </span>
                      </>}
                    </div>
                  </>}
                  {Boolean(b?.isSkillList) && <>
                    <div>
                      {(b?.skills ?? []).map((sk, index11) => <Fragment key={index11}>
                        <div style={{
                          "padding": "10px 4px",
                          "borderBottom": "1px solid var(--border-subtle)",
                          "opacity": sk?.dim
                        } as CSSProperties}>
                          <div style={{
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "8px",
                            "flexWrap": "wrap"
                          } as CSSProperties}>
                            <button type="button" onClick={sk?.click} className={["hbs-configuration-22"].filter(Boolean).join(' ')} style={{
                              "display": "inline-block",
                              "flex": "none",
                              "fontSize": "12.5px",
                              "color": sk?.nameColor,
                              "cursor": "pointer",
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              {sk?.name}
                            </button>
                            {Boolean(sk?.changed) && <>
                              <span style={{
                                "flex": "none",
                                "fontSize": "11px",
                                "color": "var(--text-faint)",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {uiText("已改")}
                              </span>
                            </>}
                            {Boolean(sk?.isHead) && <>
                              {Boolean(sk?.srcStatic) && <>
                                <span style={{
                                  "flex": "none",
                                  "height": "16px",
                                  "padding": "0 6px",
                                  "borderRadius": "5px",
                                  "fontSize": "10.5px",
                                  "lineHeight": "16px",
                                  "background": "var(--code-bg)",
                                  "color": "var(--text-tertiary)",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {sk?.src}
                                </span>
                              </>}
                              {Boolean(sk?.srcLink) && <>
                                <button type="button" onClick={sk?.srcClick} data-hbs-tooltip={uiText("去这个插件的详情页")} className={["hbs-configuration-23"].filter(Boolean).join(' ')} style={{
                                  "flex": "none",
                                  "height": "16px",
                                  "padding": "0 6px",
                                  "borderRadius": "5px",
                                  "fontSize": "10.5px",
                                  "lineHeight": "16px",
                                  "background": "var(--accent-soft)",
                                  "color": "var(--accent)",
                                  "whiteSpace": "nowrap",
                                  "cursor": "pointer"
                                } as CSSProperties}>
                                  {(sk?.src ?? '') + " ›"}
                                </button>
                              </>}
                            </>}
                            {Boolean(sk?.hasFlag) && <>
                              <span style={{
                                "flex": "none",
                                "height": "16px",
                                "padding": "0 6px",
                                "borderRadius": "5px",
                                "fontSize": "10.5px",
                                "lineHeight": "16px",
                                "background": "var(--warning-soft)",
                                "color": "var(--warning-text)",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {sk?.flag}
                              </span>
                            </>}
                            {Boolean(sk?.hasCat) && <>
                              <div data-pop={sk?.popTag} style={{
                                "position": "relative",
                                "flex": "none"
                              } as CSSProperties}>
                                <button type="button" onClick={sk?.catClick} aria-expanded={sk?.catOpen as React.AriaAttributes["aria-expanded"]} data-hbs-tooltip={uiText("标签")} className={["hbs-configuration-24"].filter(Boolean).join(' ')} style={{
                                  "height": "19px",
                                  "padding": "0 6px",
                                  "borderRadius": "5px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "gap": "4px",
                                  "cursor": "pointer",
                                  "fontSize": "10.5px",
                                  "background": sk?.catBg,
                                  "color": sk?.catFg,
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  <span>
                                    {sk?.catName}
                                  </span>
                                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="m6 9 6 6 6-6" />
                                  </svg>
                                </button>
                                {Boolean(sk?.catOpen) && <>
                                  <AnchoredPopup onDismiss={sk?.catClose} initialFocus="input:not(:disabled), textarea:not(:disabled)" role="menu" style={{
                                    "position": "absolute",
                                    "left": "0",
                                    "top": "calc(100% + 5px)",
                                    "minWidth": "180px",
                                    "background": "var(--surface-elevated)",
                                    "border": "1px solid var(--border-subtle)",
                                    "borderRadius": "10px",
                                    "boxShadow": "var(--shadow-pop)",
                                    "padding": "5px",
                                    "zIndex": "45"
                                  } as CSSProperties}>
                                    {(sk?.catOptions ?? []).map((co, index12) => <Fragment key={index12}>
                                      <div>
                                        {Boolean(co?.isOpt) && <>
                                          <button type="button" role="menuitemcheckbox" aria-checked={co?.active as React.AriaAttributes["aria-checked"]} onClick={co?.click} className={["hbs-configuration-25"].filter(Boolean).join(' ')} style={{
                                            "display": "flex",
                                            "alignItems": "center",
                                            "gap": "8px",
                                            "width": "100%",
                                            "height": "28px",
                                            "padding": "0 8px",
                                            "borderRadius": "6px",
                                            "cursor": "pointer",
                                            "fontSize": "12px",
                                            "color": co?.optColor
                                          } as CSSProperties}>
                                            <span style={{
                                              "flex": "1",
                                              "minWidth": "0",
                                              "textAlign": "left"
                                            } as CSSProperties}>
                                              {co?.name}
                                            </span>
                                            <span style={{
                                              "flex": "none",
                                              "fontSize": "11px"
                                            } as CSSProperties}>
                                              {co?.tick}
                                            </span>
                                          </button>
                                        </>}
                                        {Boolean(co?.isNew) && <>
                                          <div style={{
                                            "borderTop": "1px solid var(--border-subtle)",
                                            "marginTop": "4px",
                                            "paddingTop": "4px"
                                          } as CSSProperties}>
                                            <button type="button" onClick={co?.newClick} className={["hbs-configuration-26"].filter(Boolean).join(' ')} style={{
                                              "display": "flex",
                                              "alignItems": "center",
                                              "width": "100%",
                                              "height": "26px",
                                              "padding": "0 8px",
                                              "borderRadius": "6px",
                                              "cursor": "pointer",
                                              "fontSize": "11.5px",
                                              "color": "var(--accent)"
                                            } as CSSProperties}>
                                              {co?.name}
                                            </button>
                                            {Boolean(co?.newOpen) && <>
                                              <input value={co?.newVal as React.ComponentProps<"input">["value"]} onChange={co?.newInput} onKeyDown={co?.newKey} placeholder={uiText("标签名，回车建")} aria-label={uiText("新建标签")} autoFocus={true as React.ComponentProps<"input">["autoFocus"]} style={{
                                                "display": "block",
                                                "width": "100%",
                                                "height": "26px",
                                                "marginTop": "3px",
                                                "borderRadius": "6px",
                                                "background": "var(--surface-2)",
                                                "border": "1px solid var(--accent)",
                                                "outline": "none",
                                                "padding": "0 8px",
                                                "fontSize": "12px",
                                                "color": "var(--text-primary)",
                                                "fontFamily": "inherit",
                                                "boxSizing": "border-box"
                                              } as CSSProperties} />
                                            </>}
                                          </div>
                                        </>}
                                        {Boolean(co?.isMgr) && <>
                                          <button type="button" role="menuitem" onClick={co?.click} className={["hbs-configuration-27"].filter(Boolean).join(' ')} style={{
                                            "display": "flex",
                                            "alignItems": "center",
                                            "width": "100%",
                                            "height": "27px",
                                            "padding": "0 8px",
                                            "borderRadius": "6px",
                                            "cursor": "pointer",
                                            "fontSize": "11.5px",
                                            "color": "var(--accent)",
                                            "borderTop": "1px solid var(--border-subtle)",
                                            "marginTop": "4px"
                                          } as CSSProperties}>
                                            {co?.name}
                                          </button>
                                        </>}
                                      </div>
                                    </Fragment>)}
                                  </AnchoredPopup>
                                </>}
                              </div>
                            </>}
                            {sk?.shortcutPicker}
                            <div style={{
                              "flex": "1",
                              "minWidth": "8px"
                            } as CSSProperties} />
                            {Boolean(sk?.tok) && <>
                              <span data-hbs-tooltip={sk?.tokTitle} style={{
                                "flex": "none",
                                "fontSize": "11px",
                                "color": "var(--text-tertiary)",
                                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                                "fontVariantNumeric": "tabular-nums",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {sk?.tok}
                              </span>
                            </>}
                            {Boolean(sk?.hasToggle) && <>
                              <button type="button" role="switch" aria-checked={sk?.on as React.AriaAttributes["aria-checked"]} aria-label={sk?.name as React.AriaAttributes["aria-label"]} onClick={sk?.toggle} style={{
                                "flex": "none",
                                "width": "34px",
                                "height": "20px",
                                "borderRadius": "10px",
                                "background": sk?.tBg,
                                "cursor": "pointer",
                                "padding": "2px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": sk?.tJust,
                                "transition": "background-color 160ms ease"
                              } as CSSProperties}>
                                <div style={{
                                  "width": "16px",
                                  "height": "16px",
                                  "borderRadius": "50%",
                                  "background": "var(--accent-contrast)",
                                  "boxShadow": "var(--shadow)"
                                } as CSSProperties} />
                              </button>
                            </>}
                          </div>
                          {Boolean(sk?.hasRow2) && <>
                            <div style={{
                              "display": "flex",
                              "alignItems": "flex-end",
                              "gap": "10px",
                              "paddingTop": "4px"
                            } as CSSProperties}>
                              <span style={{
                                "flex": "1",
                                "minWidth": "0",
                                "fontSize": "11.5px",
                                "color": sk?.descColor,
                                "overflow": "hidden",
                                "textOverflow": "ellipsis",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {sk?.desc}
                              </span>
                              <div style={{
                                "flex": "none",
                                "maxWidth": "100%",
                                "display": "flex",
                                "flexWrap": "wrap",
                                "justifyContent": "flex-end",
                                "alignItems": "center",
                                "gap": "2px"
                              } as CSSProperties}>
                                {(sk?.acts ?? []).map((ska, index16) => <Fragment key={index16}>
                                  <button type="button" onClick={ska?.click} className={["hbs-configuration-31"].filter(Boolean).join(' ')} style={{
                                    "flex": "none",
                                    "height": "22px",
                                    "padding": "0 7px",
                                    "borderRadius": "6px",
                                    "display": "flex",
                                    "alignItems": "center",
                                    "cursor": "pointer",
                                    "fontSize": "11px",
                                    "color": ska?.color,
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {ska?.label}
                                  </button>
                                </Fragment>)}
                              </div>
                            </div>
                          </>}
                          {Boolean(sk?.hasExtHint) && <>
                            <div style={{
                              "fontSize": "10.5px",
                              "color": "var(--text-faint)",
                              "paddingTop": "3px"
                            } as CSSProperties}>
                              {sk?.extHint}
                            </div>
                          </>}
                        </div>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isLocks) && <>
                    <div>
                      {(b?.locks ?? []).map((lk, index18) => <Fragment key={index18}>
                        <div style={{
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "9px",
                          "minHeight": "36px",
                          "padding": "6px 4px",
                          "borderBottom": "1px solid var(--border-subtle)",
                          "flexWrap": "wrap"
                        } as CSSProperties}>
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                            "flex": "none"
                          } as CSSProperties}>
                            <rect x="4" y="11" width="16" height="10" rx="2" />
                            <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                          </svg>
                          <span style={{
                            "flex": "none",
                            "fontSize": "12.5px",
                            "color": "var(--text-secondary)",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {lk?.name}
                          </span>
                          <span style={{
                            "flex": "1",
                            "minWidth": "60px",
                            "fontSize": "11.5px",
                            "color": "var(--text-tertiary)",
                            "textWrap": "pretty"
                          } as CSSProperties}>
                            {lk?.why}
                          </span>
                          {Boolean(lk?.hasTag) && <>
                            <span style={{
                              "flex": "none",
                              "height": "16px",
                              "padding": "0 6px",
                              "borderRadius": "5px",
                              "fontSize": "10.5px",
                              "lineHeight": "16px",
                              "background": "var(--code-bg)",
                              "color": "var(--text-faint)",
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              {lk?.tag}
                            </span>
                          </>}
                        </div>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isChips) && <>
                    <div style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "6px",
                      "flexWrap": "wrap"
                    } as CSSProperties}>
                      {(b?.chips ?? []).map((cp, index19) => <Fragment key={index19}>
                        <button type="button" role="checkbox" aria-checked={cp?.on as React.AriaAttributes["aria-checked"]} onClick={cp?.click} className={["hbs-configuration-34"].filter(Boolean).join(' ')} style={{
                          "flex": "none",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "5px",
                          "height": "26px",
                          "padding": "0 10px",
                          "borderRadius": "7px",
                          "cursor": "pointer",
                          "fontSize": "11.5px",
                          "whiteSpace": "nowrap",
                          "background": cp?.cBg,
                          "border": cp?.cBd,
                          "color": cp?.cFg
                        } as CSSProperties}>
                          {Boolean(cp?.on) && <>
                            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" style={{
                              "flex": "none"
                            } as CSSProperties}>
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                          </>}
                          <span>
                            {cp?.label}
                          </span>
                        </button>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isBtns) && <>
                    <div style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "8px",
                      "flexWrap": "wrap"
                    } as CSSProperties}>
                      {(b?.btns2 ?? []).map((b2, index20) => <Fragment key={index20}>
                        <button type="button" onClick={b2?.click} className={["hbs-configuration-35"].filter(Boolean).join(' ')} style={{
                          "flex": "none",
                          "height": "28px",
                          "padding": "0 13px",
                          "borderRadius": "7px",
                          "display": "flex",
                          "alignItems": "center",
                          "cursor": "pointer",
                          "whiteSpace": "nowrap",
                          "fontSize": "12px",
                          "fontWeight": b2?.w,
                          "background": b2?.bg,
                          "color": b2?.fg,
                          "border": b2?.bd
                        } as CSSProperties}>
                          {b2?.label}
                        </button>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isNote) && <>
                    <div style={{
                      "display": "flex",
                      "alignItems": "baseline",
                      "gap": "6px",
                      "flexWrap": "wrap",
                      "marginBottom": "12px",
                      "padding": b?.notePad,
                      "borderRadius": b?.noteRadius,
                      "background": b?.noteBg
                    } as CSSProperties}>
                      <span style={{
                        "fontSize": "11.5px",
                        "color": "var(--text-tertiary)",
                        "lineHeight": "1.6",
                        "textWrap": "pretty"
                      } as CSSProperties}>
                        {b?.note}
                      </span>
                      {Boolean(b?.hasNoteLink) && <>
                        <button type="button" onClick={b?.noteLinkClick} className={["hbs-configuration-36"].filter(Boolean).join(' ')} style={{
                          "display": "inline-block",
                          "fontSize": "11.5px",
                          "color": "var(--accent)",
                          "cursor": "pointer",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {b?.noteLink}
                        </button>
                      </>}
                    </div>
                  </>}
                  {Boolean(b?.isWarnNote) && <>
                    <div style={{
                      "display": "flex",
                      "alignItems": "flex-start",
                      "gap": "6px",
                      "padding": "0 2px",
                      "margin": "-6px 0 12px"
                    } as CSSProperties}>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--warning-text)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                        "flex": "none",
                        "marginTop": "2px"
                      } as CSSProperties}>
                        <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
                        <path d="M12 9v4M12 17h.01" />
                      </svg>
                      <span style={{
                        "fontSize": "11.5px",
                        "color": "var(--warning-text)",
                        "lineHeight": "1.6",
                        "textWrap": "pretty"
                      } as CSSProperties}>
                        {b?.warnNote}
                      </span>
                    </div>
                  </>}
                  {Boolean(b?.isPlainNote) && <>
                    <div style={{
                      "padding": "0 2px",
                      "margin": "-6px 0 12px",
                      "fontSize": "11.5px",
                      "lineHeight": "1.7",
                      "color": "var(--text-tertiary)",
                      "textWrap": "pretty"
                    } as CSSProperties}>
                      {b?.plainNote}
                    </div>
                  </>}
                  {Boolean(b?.isSeg) && <>
                    <div style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "2px",
                      "flexWrap": "wrap"
                    } as CSSProperties}>
                      {(b?.segs ?? []).map((sg, index21) => <Fragment key={index21}>
                        <button type="button" role="radio" aria-checked={sg?.on as React.AriaAttributes["aria-checked"]} aria-disabled={sg?.aria as React.AriaAttributes["aria-disabled"]} tabIndex={sg?.tabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={sg?.why as React.ComponentProps<"button">["title"]} aria-description={sg?.why as React.ComponentProps<"button">["title"]} onClick={sg?.click} className={["hbs-configuration-37"].filter(Boolean).join(' ')} style={{
                          "height": "26px",
                          "padding": "0 10px",
                          "borderRadius": "7px",
                          "display": "flex",
                          "alignItems": "center",
                          "cursor": "pointer",
                          "fontSize": "12px",
                          "fontWeight": sg?.weight,
                          "color": sg?.color,
                          "background": sg?.bg
                        } as CSSProperties}>
                          {sg?.name}
                        </button>
                      </Fragment>)}
                      {Boolean(b?.segCfg) && <>
                        <span style={{
                          "flex": "1",
                          "minWidth": "8px"
                        } as CSSProperties} />
                        <button type="button" onClick={b?.cfgClick} data-hbs-tooltip={uiText("界面是文件的视图，不是文件的替代品")} className={["hbs-configuration-38"].filter(Boolean).join(' ')} style={{
                          "display": "inline-block",
                          "flex": "none",
                          "fontSize": "11.5px",
                          "color": "var(--text-tertiary)",
                          "cursor": "pointer",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {uiText("打开配置文件 ↗")}
                        </button>
                      </>}
                    </div>
                  </>}
                  {Boolean(b?.isColorCard && values.v?.themeAdvRows?.length) && <>
                    <div style={{
                      "background": "var(--surface-1)",
                      "border": "1px solid var(--border-subtle)",
                      "borderRadius": "10px"
                    } as CSSProperties}>
                      {(values.v?.themeAdvRows ?? []).map((row, rowIdx, arr) => (
                        <ThemeColorOverrideRow
                          key={row?.settingKey ?? rowIdx}
                          row={row}
                          isLast={rowIdx === arr.length - 1}
                          svLabel={uiText("饱和度与明度")}
                          hueLabel={uiText("色相")}
                        />
                      ))}
                    </div>
                  </>}
                  {Boolean(b?.isCard) && <>
                    <div style={{
                      "background": "var(--surface-1)",
                      "border": "1px solid var(--border-subtle)",
                      "borderRadius": "10px"
                    } as CSSProperties}>
                      {(b?.rows ?? []).map((r, index22) => <Fragment key={index22}>
                        <div data-setting-key={r?.settingKey} tabIndex={r?.settingKey ? -1 : undefined} aria-label={r?.settingKey && typeof r.label === 'string' ? r.label : undefined} style={{
                          "display": "flex",
                          "flexDirection": r?.dir,
                          "flexWrap": r?.dir === 'column' ? undefined : "wrap",
                          "alignItems": r?.align,
                          "gap": r?.gap,
                          "padding": r?.dir === 'column' ? "14px 16px" : (r?.hasDesc || r?.hasWarn) ? "12px 16px" : "8px 16px",
                          "minHeight": r?.minH,
                          "boxSizing": "border-box",
                          "borderBottom": r?.sep
                        } as CSSProperties}>
                          <div style={{
                            "flex": r?.dir === 'column' ? "1" : "1 1 180px",
                            "minWidth": "0",
                            "display": "flex",
                            "flexDirection": "column",
                            "gap": "3px"
                          } as CSSProperties}>
                            {Boolean(r?.headerBadge) ? (
                              <div style={{
                                "display": "flex",
                                "alignItems": "baseline",
                                "justifyContent": "space-between",
                                "gap": "12px",
                                "flexWrap": "wrap"
                              } as CSSProperties}>
                                <label htmlFor={r?.isTextarea && r?.settingKey ? `hbs-setting-${r.settingKey}` : undefined} style={{
                                  "fontSize": "12.5px",
                                  "color": r?.labelColor
                                } as CSSProperties}>
                                  {r?.label}
                                </label>
                                <span
                                  className="hbs-config-header-badge"
                                  style={{
                                    "flex": "none",
                                    "display": "inline-flex",
                                    "alignItems": "baseline",
                                    "gap": "5px",
                                    "fontSize": "11.5px",
                                    "lineHeight": "1.4",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}
                                >
                                  {Boolean(r?.headerBadge?.label) && (
                                    <span style={{ "color": "var(--text-tertiary)" } as CSSProperties}>
                                      {r?.headerBadge?.label}{' '}
                                    </span>
                                  )}
                                  <span style={{
                                    "color": "var(--text-secondary)",
                                    "fontVariantNumeric": "tabular-nums"
                                  } as CSSProperties}>
                                    {r?.headerBadge?.value}
                                  </span>
                                </span>
                              </div>
                            ) : (
                              <span style={{
                                "fontSize": "12.5px",
                                "color": r?.labelColor
                              } as CSSProperties}>
                                {r?.label}
                              </span>
                            )}
                            {Boolean(r?.hasDesc) && <>
                              <span style={{
                                "fontSize": "11.5px",
                                "color": "var(--text-tertiary)",
                                "lineHeight": "1.5",
                                "textWrap": "pretty"
                              } as CSSProperties}>
                                {r?.desc}
                              </span>
                            </>}
                            {Boolean(r?.hasWarn) && <>
                              <span style={{
                                "fontSize": "11.5px",
                                "color": "var(--warning-text)",
                                "lineHeight": "1.5",
                                "textWrap": "pretty"
                              } as CSSProperties}>
                                {r?.warn}
                              </span>
                            </>}
                          </div>
                          <div style={{
                            "flex": "none",
                            "display": "flex",
                            "alignItems": "center",
                            "justifyContent": "flex-end",
                            "gap": "8px",
                            "width": r?.ctlW
                          } as CSSProperties}>
                            {Boolean(r?.isToggle) && <>
                              <button type="button" role="switch" aria-checked={r?.on as React.AriaAttributes["aria-checked"]} aria-label={r?.label as React.AriaAttributes["aria-label"]} aria-disabled={r?.lockFlag as React.AriaAttributes["aria-disabled"]} tabIndex={r?.ctlTabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={r?.lockWhy as React.ComponentProps<"button">["title"]} aria-description={r?.lockWhy as React.ComponentProps<"button">["title"]} onClick={r?.click} style={{
                                "width": "36px",
                                "height": "20px",
                                "borderRadius": "10px",
                                "background": r?.tBg,
                                "cursor": r?.ctlCursor,
                                "padding": "2px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": r?.tJust,
                                "transition": "background-color 160ms ease"
                              } as CSSProperties}>
                                <div style={{
                                  "width": "16px",
                                  "height": "16px",
                                  "borderRadius": "50%",
                                  "background": "var(--accent-contrast)",
                                  "boxShadow": "var(--shadow)"
                                } as CSSProperties} />
                              </button>
                            </>}
                            {Boolean(r?.isSelect) && <>
                              <div style={{
                                "position": "relative"
                              } as CSSProperties}>
                                <button type="button" onClick={r?.click} className={["hbs-configuration-39"].filter(Boolean).join(' ')} style={{
                                  "height": "28px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "gap": "8px",
                                  "padding": "0 9px 0 11px",
                                  "borderRadius": "7px",
                                  "background": "var(--surface-2)",
                                  "border": "1px solid var(--border-subtle)",
                                  "cursor": "pointer",
                                  "fontSize": "12px",
                                  "color": r?.valColor,
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  <span>
                                    {r?.value}
                                  </span>
                                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                                    "flex": "none"
                                  } as CSSProperties}>
                                    <path d="m6 9 6 6 6-6" />
                                  </svg>
                                </button>
                                {Boolean(r?.ddOpen) && <>
                                  <AnchoredPopup onDismiss={r?.ddClose} style={{
                                    "position": "absolute",
                                    "right": "0",
                                    "top": "32px",
                                    "minWidth": "172px",
                                    "background": "var(--surface-elevated)",
                                    "borderRadius": "9px",
                                    "border": "1px solid var(--border-subtle)",
                                    "boxShadow": "var(--shadow-pop)",
                                    "padding": "4px",
                                    "zIndex": "95"
                                  } as CSSProperties}>
                                    {(r?.ddOptions ?? []).map((o, index23) => <Fragment key={index23}>
                                      <button type="button" role="option" aria-selected={o?.active as React.AriaAttributes["aria-selected"]} aria-disabled={o?.dead as React.AriaAttributes["aria-disabled"]} tabIndex={o?.tabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={o?.why2 as React.ComponentProps<"button">["title"]} aria-description={o?.why2 as React.ComponentProps<"button">["title"]} onClick={o?.click} className={["hbs-configuration-40"].filter(Boolean).join(' ')} style={{
                                        "width": "100%",
                                        "display": "flex",
                                        "alignItems": "center",
                                        "gap": "8px",
                                        "height": "28px",
                                        "padding": "0 9px",
                                        "borderRadius": "6px",
                                        "cursor": "pointer",
                                        "fontSize": "12px",
                                        "color": "var(--text-primary)",
                                        "textAlign": "left",
                                        "whiteSpace": "nowrap"
                                      } as CSSProperties}>
                                        {Boolean(o?.live) && <>
                                          <span style={{
                                            "flex": "1",
                                            "textAlign": "left"
                                          } as CSSProperties}>
                                            {o?.name}
                                          </span>
                                        </>}
                                        {Boolean(o?.dead) && <>
                                          <span style={{
                                            "flex": "1",
                                            "textAlign": "left",
                                            "color": "var(--text-faint)"
                                          } as CSSProperties}>
                                            {o?.name}
                                          </span>
                                          <span style={{
                                            "flex": "none",
                                            "fontSize": "11px",
                                            "color": "var(--text-faint)"
                                          } as CSSProperties}>
                                            {o?.why}
                                          </span>
                                        </>}
                                        {Boolean(o?.active) && <>
                                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{
                                            "flex": "none"
                                          } as CSSProperties}>
                                            <path d="M20 6 9 17l-5-5" />
                                          </svg>
                                        </>}
                                      </button>
                                    </Fragment>)}
                                  </AnchoredPopup>
                                </>}
                              </div>
                              {Boolean(r?.hasSelNote) && <>
                                <span style={{
                                  "flex": "none",
                                  "maxWidth": "210px",
                                  "textAlign": "right",
                                  "fontSize": "11.5px",
                                  "lineHeight": "1.45",
                                  "color": "var(--text-tertiary)",
                                  "textWrap": "pretty"
                                } as CSSProperties}>
                                  {r?.selNote}
                                </span>
                              </>}
                            </>}
                            {Boolean(r?.isSeg) && <>
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "2px"
                              } as CSSProperties}>
                                {(r?.segs ?? []).map((sr, index24) => <Fragment key={index24}>
                                  <button type="button" aria-disabled={sr?.aria as React.AriaAttributes["aria-disabled"]} tabIndex={sr?.tabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={sr?.why as React.ComponentProps<"button">["title"]} aria-description={sr?.why as React.ComponentProps<"button">["title"]} onClick={sr?.click} className={["hbs-configuration-41"].filter(Boolean).join(' ')} style={{
                                    "height": "26px",
                                    "padding": "0 10px",
                                    "borderRadius": "7px",
                                    "display": "flex",
                                    "alignItems": "center",
                                    "cursor": sr?.cursor,
                                    "fontSize": "12px",
                                    "whiteSpace": "nowrap",
                                    "fontWeight": sr?.weight,
                                    "color": sr?.color,
                                    "background": sr?.bg,
                                    "--hbs-configuration-41-color": sr?.hoverColor
                                  } as CSSProperties}>
                                    {sr?.name}
                                  </button>
                                </Fragment>)}
                              </div>
                            </>}
                            {Boolean(r?.isIconSeg) && <>
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "6px",
                                "flexWrap": "wrap"
                              } as CSSProperties}>
                                {(r?.iconSegs ?? []).map((im, index25) => <Fragment key={index25}>
                                  <button type="button" role="radio" aria-checked={im?.on as React.AriaAttributes["aria-checked"]} onClick={im?.click} className={["hbs-configuration-42"].filter(Boolean).join(' ')} style={{
                                    "height": "30px",
                                    "padding": "0 10px",
                                    "borderRadius": "7px",
                                    "display": "flex",
                                    "alignItems": "center",
                                    "gap": "8px",
                                    "cursor": "pointer",
                                    "background": im?.bg,
                                    "border": "1px solid " + (im?.bd ?? '')
                                  } as CSSProperties}>
                                    <span style={{
                                      "display": "flex",
                                      "alignItems": "center",
                                      "gap": "4px"
                                    } as CSSProperties}>
                                      <div className="sc-host" data-sc-name="鸿宝书 文件图标">
                                        {slots.FileIcon?.({
                                          "kind": "file",
                                          "path": "a.tsx",
                                          "size": "16",
                                          "mode": im?.mode,
                                          "color": "var(--text-tertiary)"
                                        })}
                                      </div>
                                      <div className="sc-host" data-sc-name="鸿宝书 文件图标">
                                        {slots.FileIcon?.({
                                          "kind": "file",
                                          "path": "b.md",
                                          "size": "16",
                                          "mode": im?.mode,
                                          "color": "var(--text-tertiary)"
                                        })}
                                      </div>
                                      <div className="sc-host" data-sc-name="鸿宝书 文件图标">
                                        {slots.FileIcon?.({
                                          "kind": "file",
                                          "path": "c.xlsx",
                                          "size": "16",
                                          "mode": im?.mode,
                                          "color": "var(--text-tertiary)"
                                        })}
                                      </div>
                                    </span>
                                    <span style={{
                                      "fontSize": "12px",
                                      "whiteSpace": "nowrap",
                                      "fontWeight": im?.weight,
                                      "color": im?.color
                                    } as CSSProperties}>
                                      {im?.name}
                                    </span>
                                  </button>
                                </Fragment>)}
                              </div>
                            </>}
                            {Boolean(r?.isInput) && <>
                              <input aria-label={typeof r?.label === 'string' ? r.label : undefined} inputMode={r?.inputMode} placeholder={r?.ph as React.ComponentProps<"input">["placeholder"]} value={r?.dval as React.ComponentProps<"input">["value"]} onChange={r?.input} onBlur={r?.blur} onKeyDown={r?.inputKeyDown} className={["hbs-configuration-43"].filter(Boolean).join(' ')} style={{
                                "width": r?.inputW,
                                "height": "28px",
                                "borderRadius": "7px",
                                "background": "var(--surface-2)",
                                "border": "1px solid var(--border-subtle)",
                                "outline": "none",
                                "padding": r?.unitSuffix ? "0 6px" : "0 11px",
                                "textAlign": r?.unitSuffix ? "center" : undefined,
                                "fontSize": "12px",
                                "color": "var(--text-primary)",
                                "fontFamily": "inherit",
                                "fontVariantNumeric": r?.unitSuffix ? "tabular-nums" : undefined,
                                "boxSizing": "border-box"
                              } as CSSProperties} />
                              {Boolean(r?.unitSuffix) && (
                                <span style={{
                                  "flex": "none",
                                  "fontSize": "12px",
                                  "color": "var(--text-tertiary)",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {r?.unitSuffix}
                                </span>
                              )}
                            </>}
                            {Boolean(r?.pillSelects?.length) && (
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "6px",
                                "flexWrap": "wrap"
                              } as CSSProperties}>
                                {(r?.pillSelects ?? []).map((pill, pillIdx) => (
                                  <ThemeCapsuleDropdown key={pill?.id ?? pillIdx} pill={pill} />
                                ))}
                              </div>
                            )}
                            {Boolean(r?.isRangeSlider) && <>
                              <input
                                type="range"
                                min={r?.rangeMin ?? 0}
                                max={r?.rangeMax ?? 100}
                                step={r?.rangeStep ?? 1}
                                value={r?.rangeVal ?? 45}
                                aria-label={typeof r?.label === 'string' ? r.label : undefined}
                                aria-valuetext={typeof r?.valueText === 'string' ? r.valueText : undefined}
                                onChange={r?.rangeInput}
                                onPointerUp={r?.rangeCommit}
                                onKeyUp={r?.rangeCommit}
                                onBlur={r?.rangeCommit}
                                className="hbs-contrast-slider"
                                style={{
                                  "--slider-progress": r?.pct ?? "45%"
                                } as CSSProperties}
                              />
                              <span style={{
                                "flex": "none",
                                "minWidth": "28px",
                                "textAlign": "right",
                                "fontSize": "12px",
                                "color": "var(--text-secondary)",
                                "fontVariantNumeric": "tabular-nums"
                              } as CSSProperties}>
                                {r?.valueText}
                              </span>
                            </>}
                            {Boolean(r?.isTextarea) && <>
                              <textarea id={r?.headerBadge && r?.settingKey ? `hbs-setting-${r.settingKey}` : undefined} aria-label={r?.headerBadge && r?.settingKey ? undefined : (typeof r?.label === 'string' ? r.label : undefined)} placeholder={r?.ph as React.ComponentProps<"textarea">["placeholder"]} value={r?.dval as React.ComponentProps<"textarea">["value"]} onChange={r?.input} onBlur={r?.blur} className={["hbs-configuration-44"].filter(Boolean).join(' ')} style={{
                                "width": "100%",
                                "minHeight": r?.taMinH,
                                "resize": "vertical",
                                "borderRadius": "8px",
                                "background": "var(--surface-2)",
                                "border": "1px solid var(--border-subtle)",
                                "outline": "none",
                                "padding": "9px 11px",
                                "fontSize": "12px",
                                "lineHeight": "1.7",
                                "color": "var(--text-primary)",
                                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                              } as CSSProperties} />
                            </>}
                            {Boolean(r?.isBtn) && <>
                              <button type="button" onClick={r?.click} className={["hbs-configuration-45"].filter(Boolean).join(' ')} style={{
                                "height": "28px",
                                "padding": "0 12px",
                                "borderRadius": "7px",
                                "display": "flex",
                                "alignItems": "center",
                                "cursor": "pointer",
                                "whiteSpace": "nowrap",
                                "fontSize": "12px",
                                "fontWeight": r?.btnWeight,
                                "background": r?.btnBg,
                                "color": r?.btnColor,
                                "border": r?.btnBorder
                              } as CSSProperties}>
                                {r?.btnLabel}
                              </button>
                            </>}
                            {Boolean(r?.isSlider) && <>
                              <button type="button" aria-label={r?.label as React.AriaAttributes["aria-label"]} onClick={r?.slide} style={{
                                "position": "relative",
                                "width": "160px",
                                "height": "14px",
                                "display": "flex",
                                "alignItems": "center",
                                "cursor": "pointer",
                                "flex": "none"
                              } as CSSProperties}>
                                <div style={{
                                  "width": "100%",
                                  "height": "3px",
                                  "borderRadius": "2px",
                                  "background": "var(--surface-2)"
                                } as CSSProperties} />
                                <div style={{
                                  "position": "absolute",
                                  "left": "0",
                                  "top": "5.5px",
                                  "height": "3px",
                                  "borderRadius": "2px",
                                  "background": "var(--accent)",
                                  "width": r?.pct
                                } as CSSProperties} />
                                <div style={{
                                  "position": "absolute",
                                  "top": "0",
                                  "left": r?.pct,
                                  "width": "14px",
                                  "height": "14px",
                                  "borderRadius": "50%",
                                  "marginLeft": "-7px",
                                  "background": "var(--accent-contrast)",
                                  "border": "1px solid var(--border-subtle)",
                                  "boxShadow": "var(--shadow)"
                                } as CSSProperties} />
                              </button>
                              <span style={{
                                "flex": "none",
                                "minWidth": "54px",
                                "textAlign": "right",
                                "fontSize": "11.5px",
                                "color": "var(--text-tertiary)",
                                "fontVariantNumeric": "tabular-nums"
                              } as CSSProperties}>
                                {r?.valueText}
                              </span>
                            </>}
                            {Boolean(r?.isBar) && <>
                              <div style={{
                                "width": "160px",
                                "height": "6px",
                                "borderRadius": "3px",
                                "background": "var(--surface-2)",
                                "overflow": "hidden",
                                "flex": "none"
                              } as CSSProperties}>
                                <div style={{
                                  "height": "100%",
                                  "borderRadius": "3px",
                                  "background": r?.barColor,
                                  "width": r?.pct
                                } as CSSProperties} />
                              </div>
                              <span style={{
                                "flex": "none",
                                "minWidth": "54px",
                                "textAlign": "right",
                                "fontSize": "11.5px",
                                "color": "var(--text-tertiary)",
                                "fontVariantNumeric": "tabular-nums"
                              } as CSSProperties}>
                                {r?.valueText}
                              </span>
                            </>}
                            {Boolean(r?.isRO) && <>
                              {Boolean(r?.roLock) && <>
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                                  "flex": "none"
                                } as CSSProperties}>
                                  <rect x="4" y="11" width="16" height="10" rx="2" />
                                  <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                                </svg>
                              </>}
                              <span style={{
                                "flex": "none",
                                "fontSize": "12px",
                                "color": r?.roColor,
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {r?.roValue}
                              </span>
                              {Boolean(r?.hasROLink) && <>
                                <button type="button" onClick={r?.roClick} className={["hbs-configuration-46"].filter(Boolean).join(' ')} style={{
                                  "display": "inline-block",
                                  "flex": "none",
                                  "fontSize": "11.5px",
                                  "color": "var(--accent)",
                                  "cursor": "pointer",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {r?.roLink}
                                </button>
                              </>}
                            </>}
                            {Boolean(r?.isSwatch) && <>
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "8px"
                              } as CSSProperties}>
                                {(r?.swatches ?? []).map((sw, index26) => <Fragment key={index26}>
                                  <button type="button" aria-label={sw?.title as React.AriaAttributes["aria-label"]} onClick={sw?.click} data-hbs-tooltip={sw?.title as React.ComponentProps<"button">["title"]} style={{
                                    "display": "block",
                                    "width": "22px",
                                    "height": "22px",
                                    "borderRadius": "7px",
                                    "cursor": "pointer",
                                    "background": sw?.color,
                                    "border": "1.5px solid " + (sw?.bd ?? ''),
                                    "boxShadow": sw?.ring
                                  } as CSSProperties} />
                                </Fragment>)}
                              </div>
                            </>}
                            {Boolean(r?.hasActs) && <>
                              {(r?.acts ?? []).map((ra, index27) => <Fragment key={index27}>
                                <button type="button" onClick={ra?.click} className={["hbs-configuration-47"].filter(Boolean).join(' ')} style={{
                                  "display": "inline-block",
                                  "flex": "none",
                                  "fontSize": "11.5px",
                                  "color": ra?.c,
                                  "cursor": "pointer",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {ra?.label}
                                </button>
                              </Fragment>)}
                            </>}
                            {Boolean(r?.hasInh) && <>
                              <span style={{
                                "flex": "none",
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "5px",
                                "fontSize": "11.5px",
                                "color": r?.inhColor,
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {Boolean(r?.inhOvr) && <>
                                  <span style={{
                                    "flex": "none",
                                    "width": "4px",
                                    "height": "4px",
                                    "borderRadius": "50%",
                                    "background": "var(--accent)"
                                  } as CSSProperties} />
                                </>}
                                <span>
                                  {r?.inhText}
                                </span>
                              </span>
                              <button type="button" onClick={r?.inhClick} className={["hbs-configuration-48"].filter(Boolean).join(' ')} style={{
                                "display": "inline-block",
                                "flex": "none",
                                "fontSize": "11.5px",
                                "color": "var(--accent)",
                                "cursor": "pointer",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {r?.inhAct}
                              </button>
                            </>}
                          </div>
                        </div>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isExtDetail) && <>
                    <div className="hbs-configuration-extension-detail" style={{
                      "display": "flex",
                      "flexDirection": "column",
                      "gap": "22px",
                      "minWidth": "0"
                    } as CSSProperties}>
                      <button type="button" onClick={b?.back} title={typeof b?.crumb === "string" ? b.crumb : undefined} className={["hbs-configuration-49"].filter(Boolean).join(' ')} style={{
                        "flex": "none",
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "6px",
                        "height": "24px",
                        "padding": "0 6px",
                        "marginLeft": "-6px",
                        "borderRadius": "6px",
                        "cursor": "pointer",
                        "fontSize": "11.5px",
                        "color": "var(--text-tertiary)",
                        "whiteSpace": "nowrap",
                        "alignSelf": "flex-start"
                      } as CSSProperties}>
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                          "flex": "none"
                        } as CSSProperties}>
                          <path d="m15 18-6-6 6-6" />
                        </svg>
                        <span>
                          {b?.crumb}
                        </span>
                      </button>
                      <div className="hbs-configuration-extension-header" style={{
                        "display": "flex",
                        "alignItems": "flex-start",
                        "gap": "14px",
                        "minWidth": "0",
                        "padding": "15px 16px",
                        "background": "var(--surface-1)",
                        "border": "1px solid var(--border-subtle)",
                        "borderRadius": "12px"
                      } as CSSProperties}>
                        <ExtensionIconTile iconUrl={b?.iconUrl} size={44} radius={11} glyphSize={20} />
                        <div style={{
                          "flex": "1",
                          "minWidth": "0",
                          "display": "flex",
                          "flexDirection": "column",
                          "gap": "4px"
                        } as CSSProperties}>
                          <div style={{
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "8px",
                            "flexWrap": "wrap"
                          } as CSSProperties}>
                            <span style={{
                              "fontSize": "15px",
                              "fontWeight": "600",
                              "color": "var(--text-primary)",
                              "fontFamily": b?.nameFont
                            } as CSSProperties}>
                              {b?.name}
                            </span>
                            {Boolean(b?.hasState) && <>
                              <span style={{
                                "flex": "none",
                                "height": "18px",
                                "padding": "0 7px",
                                "borderRadius": "5px",
                                "fontSize": "10.5px",
                                "fontWeight": "500",
                                "lineHeight": "18px",
                                "background": "var(--surface-2)",
                                "color": b?.stateColor,
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {b?.stateText}
                              </span>
                            </>}
                          </div>
                          {Boolean(b?.sub) && <span style={{
                            "fontSize": "12.5px",
                            "lineHeight": "1.5",
                            "color": "var(--text-secondary)",
                            "textWrap": "pretty"
                          } as CSSProperties}>
                            {b?.sub}
                          </span>}
                          {Boolean(b?.meta) && <span style={{
                            "fontSize": "11px",
                            "color": "var(--text-faint)"
                          } as CSSProperties}>
                            {b?.meta}
                          </span>}
                        </div>
                        <div style={{
                          "flex": "none",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "7px",
                          "flexWrap": "wrap",
                          "justifyContent": "flex-end",
                          "maxWidth": "340px"
                        } as CSSProperties}>
                          {(b?.acts ?? []).map((ea, index28) => <Fragment key={index28}>
                            <button type="button" onClick={ea?.click} className={["hbs-configuration-50"].filter(Boolean).join(' ')} style={{
                              "flex": "none",
                              "height": "28px",
                              "padding": "0 12px",
                              "borderRadius": "7px",
                              "display": "flex",
                              "alignItems": "center",
                              "cursor": "pointer",
                              "whiteSpace": "nowrap",
                              "fontSize": "12px",
                              "fontWeight": ea?.w,
                              "background": ea?.bg,
                              "color": ea?.fg,
                              "border": ea?.bd
                            } as CSSProperties}>
                              {ea?.label}
                            </button>
                          </Fragment>)}
                        </div>
                      </div>
                      {Boolean(b?.hasHint) && <>
                        <div style={{
                          "fontSize": "11px",
                          "color": "var(--text-faint)",
                          "marginTop": "-16px"
                        } as CSSProperties}>
                          {b?.hint}
                        </div>
                      </>}
                      {Boolean(b?.prompts?.length) && <div>
                        <div style={{
                          "fontSize": "11px",
                          "fontWeight": "500",
                          "color": "var(--text-tertiary)",
                          "padding": "0 2px 7px"
                        } as CSSProperties}>
                          {uiText("试试这个")}
                        </div>
                        <div style={{
                          "display": "flex",
                          "flexDirection": "column",
                          "gap": "1px",
                          "border": "1px solid var(--border-subtle)",
                          "borderRadius": "10px",
                          "overflow": "hidden"
                        } as CSSProperties}>
                          {(b?.prompts ?? []).map((pp, index29) => <Fragment key={index29}>
                            <button type="button" onClick={pp?.click} className={["hbs-configuration-51"].filter(Boolean).join(' ')} style={{
                              "display": "flex",
                              "alignItems": "center",
                              "gap": "10px",
                              "minHeight": "40px",
                              "padding": "9px 13px",
                              "cursor": "pointer",
                              "textAlign": "left",
                              "background": "transparent",
                              "border": "none",
                              "width": "100%"
                            } as CSSProperties}>
                              <span style={{
                                "flex": "1",
                                "minWidth": "0",
                                "fontSize": "12.5px",
                                "color": "var(--text-primary)",
                                "textWrap": "pretty"
                              } as CSSProperties}>
                                {pp?.t}
                              </span>
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                                "flex": "none"
                              } as CSSProperties}>
                                <path d="M5 12h14" />
                                <path d="m12 5 7 7-7 7" />
                              </svg>
                            </button>
                          </Fragment>)}
                        </div>
                      </div>}
                      {Boolean(b?.cats?.length) && <div>
                        <div style={{
                          "display": "flex",
                          "alignItems": "baseline",
                          "gap": "8px",
                          "padding": "0 2px 7px"
                        } as CSSProperties}>
                          <span style={{
                            "flex": "1",
                            "minWidth": "0",
                            "fontSize": "11px",
                            "fontWeight": "500",
                            "color": "var(--text-tertiary)"
                          } as CSSProperties}>
                            {b?.givesTitle}
                          </span>
                          <span style={{
                            "flex": "none",
                            "fontSize": "11px",
                            "color": "var(--text-faint)"
                          } as CSSProperties}>
                            {b?.givesMeta}
                          </span>
                        </div>
                        <div style={{
                          "background": "var(--surface-1)",
                          "border": "1px solid var(--border-subtle)",
                          "borderRadius": "10px",
                          "overflow": "hidden"
                        } as CSSProperties}>
                          {(b?.cats ?? []).map((ct, index30) => <Fragment key={index30}>
                            <div style={{
                              "padding": "11px 14px",
                              "borderTop": index30 > 0 ? "1px solid var(--border-subtle)" : "none",
                              "display": "flex",
                              "flexDirection": "column",
                              "gap": "5px"
                            } as CSSProperties}>
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "8px",
                                "flexWrap": "wrap"
                              } as CSSProperties}>
                                <span style={{
                                  "flex": "none",
                                  "fontSize": "12px",
                                  "fontWeight": "500",
                                  "color": "var(--text-primary)"
                                } as CSSProperties}>
                                  {ct?.kind}
                                </span>
                                <span style={{
                                  "flex": "none",
                                  "fontSize": "11.5px",
                                  "color": "var(--text-secondary)",
                                  "fontVariantNumeric": "tabular-nums"
                                } as CSSProperties}>
                                  {ct?.n}
                                </span>
                                <div style={{
                                  "flex": "1",
                                  "minWidth": "8px"
                                } as CSSProperties} />
                                {Boolean(ct?.hasState) && <>
                                  <span style={{
                                    "flex": "none",
                                    "display": "flex",
                                    "alignItems": "center",
                                    "gap": "5px",
                                    "fontSize": "11px",
                                    "color": ct?.stateColor,
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    <span style={{
                                      "flex": "none",
                                      "width": "5px",
                                      "height": "5px",
                                      "borderRadius": "50%",
                                      "background": ct?.stateDot
                                    } as CSSProperties} />
                                    <span>
                                      {ct?.state}
                                    </span>
                                  </span>
                                </>}
                                {Boolean(ct?.hasBtn) && <>
                                  <button type="button" onClick={ct?.btnClick} className={["hbs-configuration-52"].filter(Boolean).join(' ')} style={{
                                    "flex": "none",
                                    "height": "22px",
                                    "padding": "0 8px",
                                    "borderRadius": "6px",
                                    "display": "flex",
                                    "alignItems": "center",
                                    "cursor": "pointer",
                                    "fontSize": "11px",
                                    "color": "var(--text-secondary)",
                                    "border": "1px solid var(--border-strong)",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {ct?.btn}
                                  </button>
                                </>}
                                {Boolean(ct?.hasLink) && <>
                                  <button type="button" onClick={ct?.click} className={["hbs-configuration-53"].filter(Boolean).join(' ')} style={{
                                    "display": "inline-block",
                                    "flex": "none",
                                    "fontSize": "11.5px",
                                    "color": "var(--accent)",
                                    "cursor": "pointer",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {ct?.link}
                                  </button>
                                </>}
                              </div>
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "7px",
                                "flexWrap": "wrap"
                              } as CSSProperties}>
                                <span style={{
                                  "fontSize": "11.5px",
                                  "color": "var(--text-secondary)",
                                  "fontFamily": ct?.font,
                                  "textWrap": "pretty"
                                } as CSSProperties}>
                                  {ct?.items}
                                </span>
                                {Boolean(ct?.hasTag) && <>
                                  <span style={{
                                    "flex": "none",
                                    "height": "16px",
                                    "padding": "0 6px",
                                    "borderRadius": "5px",
                                    "fontSize": "10px",
                                    "lineHeight": "16px",
                                    "background": "var(--surface-2)",
                                    "color": "var(--text-faint)",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {ct?.tag}
                                  </span>
                                </>}
                              </div>
                              {Boolean(ct?.hasHint) && <>
                                <span style={{
                                  "fontSize": "11px",
                                  "lineHeight": "1.6",
                                  "color": "var(--text-faint)",
                                  "textWrap": "pretty"
                                } as CSSProperties}>
                                  {ct?.hint}
                                </span>
                              </>}
                            </div>
                          </Fragment>)}
                        </div>
                      </div>}
                      {Boolean(b?.permTitle) && <div>
                        <div style={{
                          "fontSize": "11px",
                          "fontWeight": "500",
                          "color": "var(--text-tertiary)",
                          "padding": "0 2px 7px"
                        } as CSSProperties}>
                          {b?.permTitle}
                        </div>
                        <div style={{
                          "background": "var(--surface-1)",
                          "border": "1px solid var(--border-subtle)",
                          "borderRadius": "10px",
                          "padding": "13px 15px",
                          "display": "flex",
                          "flexDirection": "column",
                          "gap": "9px"
                        } as CSSProperties}>
                          {Boolean(b?.permEmpty) && <>
                            <div style={{
                              "display": "flex",
                              "flexDirection": "column",
                              "gap": "4px"
                            } as CSSProperties}>
                              <span style={{
                                "fontSize": "12.5px",
                                "fontWeight": "500",
                                "color": "var(--text-primary)"
                              } as CSSProperties}>
                                {b?.permNoneT}
                              </span>
                              <span style={{
                                "fontSize": "11.5px",
                                "lineHeight": "1.65",
                                "color": "var(--text-secondary)",
                                "textWrap": "pretty"
                              } as CSSProperties}>
                                {b?.permNoneD}
                              </span>
                            </div>
                          </>}
                          {(b?.perms ?? []).map((pm, index31) => <Fragment key={index31}>
                            <div style={{
                              "display": "flex",
                              "alignItems": "baseline",
                              "gap": "12px",
                              "flexWrap": "wrap"
                            } as CSSProperties}>
                              {Boolean(pm?.mk) && <span style={{
                                "flex": "none",
                                "width": "12px",
                                "fontSize": "11px",
                                "color": "var(--warning-text)"
                              } as CSSProperties}>
                                {pm?.mk}
                              </span>}
                              <span style={{
                                "flex": "1",
                                "minWidth": "140px",
                                "fontSize": "12.5px",
                                "color": pm?.c,
                                "textWrap": "pretty"
                              } as CSSProperties}>
                                {pm?.t}
                              </span>
                              <span style={{
                                "flex": "none",
                                "fontSize": "11.5px",
                                "color": "var(--text-tertiary)",
                                "fontFamily": pm?.mono ? "var(--font-mono)" : undefined,
                                "textAlign": "right"
                              } as CSSProperties}>
                                {pm?.v}
                              </span>
                            </div>
                          </Fragment>)}
                          {Boolean(b?.hasPermNote) && <>
                            <div style={{
                              "borderTop": "1px solid var(--border-subtle)",
                              "paddingTop": "9px",
                              "fontSize": "11.5px",
                              "lineHeight": "1.65",
                              "color": "var(--text-tertiary)",
                              "textWrap": "pretty"
                            } as CSSProperties}>
                              {b?.permNote}
                            </div>
                          </>}
                          {Boolean(b?.hasPermNote2) && <>
                            <div style={{
                              "paddingTop": "7px",
                              "fontSize": "11.5px",
                              "lineHeight": "1.7",
                              "color": "var(--warning-text)",
                              "textWrap": "pretty"
                            } as CSSProperties}>
                              {b?.permNote2}
                            </div>
                          </>}
                        </div>
                      </div>}
                      {Boolean(b?.hasExtSet) && <>
                        <div>
                          <div style={{
                            "display": "flex",
                            "alignItems": "baseline",
                            "gap": "10px",
                            "padding": "0 2px 7px"
                          } as CSSProperties}>
                            <span style={{
                              "flex": "1",
                              "minWidth": "0",
                              "fontSize": "11px",
                              "fontWeight": "500",
                              "color": "var(--text-tertiary)"
                            } as CSSProperties}>
                              {uiText("设置")}
                            </span>
                            {Boolean(b?.extSetCfg) && <button type="button" onClick={b?.extSetCfg} className={["hbs-configuration-54"].filter(Boolean).join(' ')} style={{
                              "display": "inline-block",
                              "flex": "none",
                              "fontSize": "11.5px",
                              "color": "var(--text-tertiary)",
                              "cursor": "pointer",
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              {uiText("打开配置文件 ↗")}
                            </button>}
                          </div>
                          <div style={{
                            "background": "var(--surface-1)",
                            "border": "1px solid var(--border-subtle)",
                            "borderRadius": "10px",
                            "padding": "2px 15px",
                            "display": "flex",
                            "flexDirection": "column"
                          } as CSSProperties}>
                            {Boolean(b?.extSetDead) && <>
                              <div style={{
                                "padding": "10px 0 2px",
                                "fontSize": "11.5px",
                                "lineHeight": "1.6",
                                "color": "var(--warning-text)",
                                "textWrap": "pretty"
                              } as CSSProperties}>
                                {b?.extSetDeadWhy}
                              </div>
                            </>}
                            {(b?.extSet ?? []).map((xs, index32) => <Fragment key={index32}>
                              <div style={{
                                "display": "flex",
                                "flexDirection": "column",
                                "gap": "9px",
                                "padding": "12px 0",
                                "borderTop": index32 > 0 ? "1px solid " + (xs?.bd ?? 'var(--border-subtle)') : "none",
                                "opacity": b?.extSetDim
                              } as CSSProperties}>
                                <div style={{
                                  "display": "flex",
                                  "alignItems": "center",
                                  "flexWrap": "wrap",
                                  "gap": "10px 16px"
                                } as CSSProperties}>
                                  {Boolean(xs?.mk) && <span style={{
                                    "flex": "none",
                                    "width": "12px",
                                    "paddingTop": "1px",
                                    "fontSize": "11px",
                                    "color": "var(--warning-text)"
                                  } as CSSProperties}>
                                    {xs?.mk}
                                  </span>}
                                  <div style={{
                                    "flex": "1 1 220px",
                                    "minWidth": "0",
                                    "display": "flex",
                                    "flexDirection": "column",
                                    "gap": "3px"
                                  } as CSSProperties}>
                                    <span style={{
                                      "fontSize": "12.5px",
                                      "color": "var(--text-primary)",
                                      "textWrap": "pretty"
                                    } as CSSProperties}>
                                      {xs?.label}
                                    </span>
                                    {Boolean(xs?.hasDesc) && <>
                                      <span style={{
                                        "fontSize": "11.5px",
                                        "lineHeight": "1.55",
                                        "color": "var(--text-tertiary)",
                                        "textWrap": "pretty"
                                      } as CSSProperties}>
                                        {xs?.desc}
                                      </span>
                                    </>}
                                    {Boolean(xs?.hasWarn) && <>
                                      <span style={{
                                        "fontSize": "11.5px",
                                        "lineHeight": "1.55",
                                        "color": "var(--warning-text)",
                                        "textWrap": "pretty"
                                      } as CSSProperties}>
                                        {xs?.warn}
                                      </span>
                                    </>}
                                  </div>
                                  {Boolean(xs?.isSeg) && <>
                                    <div style={{
                                      "flex": "none",
                                      "marginLeft": "auto",
                                      "maxWidth": "100%",
                                      "display": "flex",
                                      "flexWrap": "wrap",
                                      "gap": "2px",
                                      "padding": "2px",
                                      "borderRadius": "8px",
                                      "background": "var(--code-bg)"
                                    } as CSSProperties}>
                                      {(xs?.segs ?? []).map((xg, index33) => <Fragment key={index33}>
                                        <button type="button" onClick={xg?.click} style={{
                                          "height": "24px",
                                          "padding": "0 9px",
                                          "borderRadius": "6px",
                                          "display": "flex",
                                          "alignItems": "center",
                                          "cursor": "pointer",
                                          "fontSize": "11.5px",
                                          "fontWeight": xg?.weight,
                                          "color": xg?.color,
                                          "background": xg?.bg,
                                          "whiteSpace": "nowrap"
                                        } as CSSProperties}>
                                          {xg?.name}
                                        </button>
                                      </Fragment>)}
                                    </div>
                                  </>}
                                  {Boolean(xs?.isSelect) && <>
                                    <div style={{
                                      "position": "relative",
                                      "flex": "none",
                                      "marginLeft": "auto",
                                      "maxWidth": "100%"
                                    } as CSSProperties}>
                                      <button type="button" aria-label={typeof xs?.label === 'string' ? xs.label : undefined} aria-expanded={Boolean(xs?.ddOpen)} onClick={xs?.click} className={["hbs-configuration-39"].filter(Boolean).join(' ')} style={{
                                        "height": "28px",
                                        "maxWidth": "min(320px, 100%)",
                                        "display": "flex",
                                        "alignItems": "center",
                                        "gap": "8px",
                                        "padding": "0 9px 0 11px",
                                        "borderRadius": "7px",
                                        "background": "var(--surface-2)",
                                        "border": "1px solid var(--border-subtle)",
                                        "cursor": "pointer",
                                        "fontSize": "12px",
                                        "color": "var(--text-primary)",
                                        "whiteSpace": "nowrap"
                                      } as CSSProperties}>
                                        <span style={{
                                          "minWidth": "0",
                                          "overflow": "hidden",
                                          "textOverflow": "ellipsis"
                                        } as CSSProperties}>
                                          {xs?.value}
                                        </span>
                                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                                          "flex": "none"
                                        } as CSSProperties}>
                                          <path d="m6 9 6 6 6-6" />
                                        </svg>
                                      </button>
                                      {Boolean(xs?.ddOpen) && <>
                                        <AnchoredPopup onDismiss={xs?.ddClose} style={{
                                          "position": "absolute",
                                          "right": "0",
                                          "top": "32px",
                                          "minWidth": "200px",
                                          "maxWidth": "min(360px, 90vw)",
                                          "background": "var(--surface-elevated)",
                                          "borderRadius": "9px",
                                          "border": "1px solid var(--border-subtle)",
                                          "boxShadow": "var(--shadow-pop)",
                                          "padding": "4px",
                                          "zIndex": "95"
                                        } as CSSProperties}>
                                          {(xs?.ddOptions ?? []).map((o, indexOpt) => <Fragment key={indexOpt}>
                                            <button type="button" role="option" aria-selected={Boolean(o?.active)} onClick={o?.click} className={["hbs-configuration-40"].filter(Boolean).join(' ')} style={{
                                              "width": "100%",
                                              "display": "flex",
                                              "alignItems": "center",
                                              "gap": "8px",
                                              "minHeight": "28px",
                                              "padding": "4px 9px",
                                              "borderRadius": "6px",
                                              "cursor": "pointer",
                                              "fontSize": "12px",
                                              "color": "var(--text-primary)",
                                              "textAlign": "left",
                                              "whiteSpace": "nowrap"
                                            } as CSSProperties}>
                                              <span style={{
                                                "flex": "1",
                                                "minWidth": "0",
                                                "overflow": "hidden",
                                                "textOverflow": "ellipsis"
                                              } as CSSProperties}>
                                                {o?.name}
                                              </span>
                                              {Boolean(o?.active) && <Check size={13} aria-hidden="true" style={{ "flex": "none", "color": "var(--accent)" } as CSSProperties} />}
                                            </button>
                                          </Fragment>)}
                                        </AnchoredPopup>
                                      </>}
                                    </div>
                                  </>}
                                  {Boolean(xs?.isInput) && <>
                                    <input
                                      type={xs?.inputType ?? "text"}
                                      aria-label={typeof xs?.label === 'string' ? xs.label : undefined}
                                      placeholder={xs?.ph as React.ComponentProps<"input">["placeholder"]}
                                      value={xs?.dval as React.ComponentProps<"input">["value"]}
                                      onChange={xs?.input}
                                      onBlur={xs?.blur}
                                      className={["hbs-configuration-43"].filter(Boolean).join(' ')}
                                      style={{
                                        "flex": "none",
                                        "marginLeft": "auto",
                                        "width": xs?.inputW ?? "240px",
                                        "maxWidth": "100%",
                                        "height": "30px",
                                        "borderRadius": "7px",
                                        "background": "var(--surface-2)",
                                        "border": "1px solid var(--border-subtle)",
                                        "outline": "none",
                                        "padding": "0 11px",
                                        "fontSize": "12px",
                                        "color": "var(--text-primary)",
                                        "fontFamily": "inherit"
                                      } as CSSProperties}
                                    />
                                  </>}
                                  {Boolean(xs?.isToggle) && <>
                                    <button type="button" role="switch" aria-checked={xs?.on as React.AriaAttributes["aria-checked"]} aria-label={xs?.label as React.AriaAttributes["aria-label"]} aria-disabled={xs?.lockFlag as React.AriaAttributes["aria-disabled"]} tabIndex={xs?.ctlTabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={xs?.lockWhy as React.ComponentProps<"button">["title"]} aria-description={xs?.lockWhy as React.ComponentProps<"button">["title"]} onClick={xs?.click} style={{
                                      "flex": "none",
                                      "marginLeft": "auto",
                                      "width": "36px",
                                      "height": "20px",
                                      "borderRadius": "10px",
                                      "background": xs?.tBg,
                                      "cursor": "pointer",
                                      "padding": "2px",
                                      "display": "flex",
                                      "alignItems": "center",
                                      "justifyContent": xs?.tJust,
                                      "transition": "background-color 160ms ease"
                                    } as CSSProperties}>
                                      <div style={{
                                        "width": "16px",
                                        "height": "16px",
                                        "borderRadius": "50%",
                                        "background": "var(--accent-contrast)",
                                        "boxShadow": "var(--shadow)"
                                      } as CSSProperties} />
                                    </button>
                                  </>}
                                </div>
                                {Boolean(xs?.isTextarea) && <>
                                  <textarea placeholder={xs?.ph as React.ComponentProps<"textarea">["placeholder"]} defaultValue={xs?.dval as React.ComponentProps<"textarea">["defaultValue"]} className={["hbs-configuration-55"].filter(Boolean).join(' ')} style={{
                                    "width": "100%",
                                    "minHeight": xs?.taMinH,
                                    "resize": "vertical",
                                    "borderRadius": "8px",
                                    "background": "var(--surface-2)",
                                    "border": "1px solid var(--border-subtle)",
                                    "outline": "none",
                                    "padding": "9px 11px",
                                    "fontSize": "12px",
                                    "lineHeight": "1.7",
                                    "color": "var(--text-primary)",
                                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                                  } as CSSProperties} />
                                </>}
                              </div>
                            </Fragment>)}
                          </div>
                          {Boolean(b?.extSetNote) && <div style={{
                            "padding": "9px 2px 0",
                            "fontSize": "11.5px",
                            "lineHeight": "1.7",
                            "color": "var(--text-secondary)",
                            "textWrap": "pretty"
                          } as CSSProperties}>
                            {b?.extSetNote}
                          </div>}
                        </div>
                        {Boolean(b?.siteAdd || b?.siteRules?.length) && <div>
                          <div style={{
                            "display": "flex",
                            "alignItems": "baseline",
                            "gap": "10px",
                            "padding": "0 2px 3px"
                          } as CSSProperties}>
                            <span style={{
                              "flex": "1",
                              "minWidth": "0",
                              "fontSize": "11px",
                              "fontWeight": "500",
                              "color": "var(--text-tertiary)"
                            } as CSSProperties}>
                              {uiText("网站规则")}
                            </span>
                            {Boolean(b?.siteAdd) && <button type="button" onClick={b?.siteAdd} className={["hbs-configuration-56"].filter(Boolean).join(' ')} style={{
                              "display": "inline-block",
                              "flex": "none",
                              "fontSize": "11.5px",
                              "color": "var(--accent)",
                              "cursor": "pointer",
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              {uiText("＋ 添加")}
                            </button>}
                          </div>
                          <div style={{
                            "padding": "0 2px 7px",
                            "fontSize": "11.5px",
                            "color": "var(--text-faint)"
                          } as CSSProperties}>
                            {uiText("为特定站点覆盖上面的默认")}
                          </div>
                          {(b?.siteRules ?? []).map((sr, index34) => <Fragment key={index34}>
                            <div style={{
                              "display": "flex",
                              "alignItems": "center",
                              "gap": "10px",
                              "minHeight": "52px",
                              "padding": "9px 13px",
                              "border": "1px solid var(--border-subtle)",
                              "borderRadius": "10px",
                              "flexWrap": "wrap"
                            } as CSSProperties}>
                              <div style={{
                                "flex": "1",
                                "minWidth": "0",
                                "display": "flex",
                                "flexDirection": "column",
                                "gap": "3px"
                              } as CSSProperties}>
                                <span style={{
                                  "fontSize": "12.5px",
                                  "color": "var(--text-primary)",
                                  "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                                  "overflow": "hidden",
                                  "textOverflow": "ellipsis",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {sr?.host}
                                </span>
                                <span style={{
                                  "fontSize": "11.5px",
                                  "color": "var(--text-tertiary)",
                                  "textWrap": "pretty"
                                } as CSSProperties}>
                                  {sr?.summary}
                                </span>
                              </div>
                              {(sr?.btns ?? []).map((sb, index35) => <Fragment key={index35}>
                                <button type="button" onClick={sb?.click} className={["hbs-configuration-57"].filter(Boolean).join(' ')} style={{
                                  "flex": "none",
                                  "height": "24px",
                                  "padding": "0 9px",
                                  "borderRadius": "6px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "cursor": "pointer",
                                  "fontSize": "11px",
                                  "color": sb?.color,
                                  "border": sb?.border,
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {sb?.label}
                                </button>
                              </Fragment>)}
                            </div>
                          </Fragment>)}
                        </div>}
                      </>}
                      {Boolean(b?.info?.length) && <div>
                        <div style={{
                          "fontSize": "11px",
                          "fontWeight": "500",
                          "color": "var(--text-tertiary)",
                          "padding": "0 2px 7px"
                        } as CSSProperties}>
                          {uiText("信息")}
                        </div>
                        <div style={{
                          "background": "var(--surface-1)",
                          "border": "1px solid var(--border-subtle)",
                          "borderRadius": "10px",
                          "padding": "2px 15px"
                        } as CSSProperties}>
                          {(b?.info ?? []).map((nf, index36) => <Fragment key={index36}>
                            <div style={{
                              "display": "flex",
                              "alignItems": "center",
                              "gap": "12px",
                              "minHeight": "36px",
                              "padding": "5px 0",
                              "borderBottom": index36 < (b?.info?.length ?? 0) - 1 ? "1px solid var(--border-subtle)" : "none",
                              "flexWrap": "wrap"
                            } as CSSProperties}>
                              <span style={{
                                "flex": "none",
                                "width": "72px",
                                "fontSize": "11.5px",
                                "color": "var(--text-tertiary)"
                              } as CSSProperties}>
                                {nf?.k}
                              </span>
                              {Boolean(nf?.hasExt) && <>
                                <button type="button" onClick={nf?.click} className={["hbs-configuration-58"].filter(Boolean).join(' ')} style={{
                                  "display": "inline-block",
                                  "flex": "1",
                                  "minWidth": "0",
                                  "textAlign": "left",
                                  "fontSize": "12px",
                                  "color": "var(--accent)",
                                  "cursor": "pointer",
                                  "fontFamily": nf?.font,
                                  "overflow": "hidden",
                                  "textOverflow": "ellipsis",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {(nf?.v ?? '') + " ↗"}
                                </button>
                              </>}
                              {Boolean(nf?.plain) && <>
                                <span style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "fontSize": "12px",
                                  "color": "var(--text-primary)",
                                  "fontFamily": nf?.font,
                                  "overflow": "hidden",
                                  "textOverflow": "ellipsis",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {nf?.v}
                                </span>
                              </>}
                              {Boolean(nf?.hasBtn) && <>
                                <button type="button" onClick={nf?.btnClick} className={["hbs-configuration-59"].filter(Boolean).join(' ')} style={{
                                  "flex": "none",
                                  "height": "24px",
                                  "padding": "0 9px",
                                  "borderRadius": "6px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "cursor": "pointer",
                                  "fontSize": "11px",
                                  "color": "var(--text-secondary)",
                                  "border": "1px solid var(--border-strong)",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {nf?.btn}
                                </button>
                              </>}
                            </div>
                          </Fragment>)}
                        </div>
                      </div>}
                    </div>
                  </>}
                  {Boolean(b?.isList) && <>
                    <div style={b?.listCard ? {
                      "background": "var(--surface-1)",
                      "border": "1px solid var(--border-subtle)",
                      "borderRadius": "11px",
                      "overflow": "hidden"
                    } as CSSProperties : undefined}>
                      {(b?.items ?? []).map((it, index37) => <Fragment key={index37}>
                        <div>
                          <div
                            className={[
                              "hbs-block",
                              b?.listCard ? "hbs-configuration-list-card-row" : "",
                              it?.hasCheckRowClick ? "hbs-configuration-check-row" : "",
                            ].filter(Boolean).join(' ')}
                            data-checked={it?.hasCheckRowClick && Boolean(it?.checked) ? 'true' : undefined}
                            data-disabled={it?.hasCheckRowClick && Boolean(it?.lockFlag) ? 'true' : undefined}
                            onClick={it?.hasCheckRowClick ? (event) => {
                              if (it?.lockFlag) return
                              if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea, [role="checkbox"], [role="radio"], [role="switch"]')) return
                              it?.checkClick?.(event)
                            } : undefined}
                            style={{
                              "display": "flex",
                              "alignItems": "center",
                              "gap": b?.listCard ? "12px" : "11px",
                              "padding": b?.listCard ? "12px 14px" : "10px 4px",
                              "borderBottom": b?.listCard
                                ? (index37 < (b?.items?.length ?? 0) - 1 ? "1px solid var(--border-subtle)" : "none")
                                : "1px solid var(--border-subtle)",
                              "minHeight": b?.listCard ? "60px" : "48px",
                              "opacity": it?.dim
                            } as CSSProperties}
                          >
                            {Boolean(it?.hasCheck) && <>
                              <button type="button" role="checkbox" aria-checked={it?.checked as React.AriaAttributes["aria-checked"]} aria-label={it?.title as React.AriaAttributes["aria-label"]} aria-disabled={it?.lockFlag as React.AriaAttributes["aria-disabled"]} tabIndex={it?.ctlTabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={it?.lockWhy as React.ComponentProps<"button">["title"]} aria-description={it?.lockWhy as React.ComponentProps<"button">["title"]} onClick={it?.checkClick} className="hbs-configuration-check" style={{
                                "flex": "none",
                                "width": "16px",
                                "height": "16px",
                                "borderRadius": "5px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": "center",
                                "cursor": it?.ctlCursor,
                                "background": it?.cBg,
                                "border": "1.5px solid " + (it?.cBd ?? '')
                              } as CSSProperties}>
                                {Boolean(it?.checked) && <>
                                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="var(--surface-1)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M20 6 9 17l-5-5" />
                                  </svg>
                                </>}
                              </button>
                            </>}
                            {Boolean(it?.hasRadio) && <>
                              <button type="button" role="radio" aria-checked={it?.radioOn as React.AriaAttributes["aria-checked"]} aria-label={it?.title as React.AriaAttributes["aria-label"]} aria-disabled={it?.lockFlag as React.AriaAttributes["aria-disabled"]} tabIndex={it?.ctlTabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={it?.lockWhy as React.ComponentProps<"button">["title"]} aria-description={it?.lockWhy as React.ComponentProps<"button">["title"]} onClick={it?.radioClick} style={{
                                "flex": "none",
                                "width": "16px",
                                "height": "16px",
                                "borderRadius": "50%",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": "center",
                                "cursor": it?.ctlCursor,
                                "border": "1.5px solid " + (it?.rBd ?? '')
                              } as CSSProperties}>
                                {Boolean(it?.radioOn) && <>
                                  <div style={{
                                    "width": "8px",
                                    "height": "8px",
                                    "borderRadius": "50%",
                                    "background": "var(--accent)"
                                  } as CSSProperties} />
                                </>}
                                {Boolean(it?.radioX) && <>
                                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="2.6" strokeLinecap="round">
                                    <path d="M18 6 6 18" />
                                    <path d="m6 6 12 12" />
                                  </svg>
                                </>}
                              </button>
                            </>}
                            {Boolean(it?.hasExtIcon) && (
                              it?.hasRowClick ? (
                                <div onClick={it?.rowClick} style={{ "flex": "none", "cursor": "pointer" } as CSSProperties}>
                                  <ExtensionIconTile iconUrl={it?.iconUrl} size={36} radius={9} glyphSize={18} />
                                </div>
                              ) : (
                                <ExtensionIconTile iconUrl={it?.iconUrl} size={36} radius={9} glyphSize={18} />
                              )
                            )}
                            {Boolean(it?.hasIcon) && <>
                              <div style={{
                                "flex": "none",
                                "width": "24px",
                                "height": "24px",
                                "borderRadius": "7px",
                                "background": it?.iconBg,
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": "center"
                              } as CSSProperties}>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke={it?.iconColor as React.ComponentProps<"svg">["stroke"]} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                                  <path d={it?.p1 as React.ComponentProps<"path">["d"]} />
                                  <path d={it?.p2 as React.ComponentProps<"path">["d"]} />
                                </svg>
                              </div>
                            </>}
                            {Boolean(it?.hasAvatar) && <>
                              <div style={{
                                "flex": "none",
                                "width": "22px",
                                "height": "22px",
                                "borderRadius": "6px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": "center",
                                "fontSize": "11px",
                                "fontWeight": "600",
                                "background": it?.avatarBg,
                                "color": it?.avatarColor
                              } as CSSProperties}>
                                {it?.avatarText}
                              </div>
                            </>}
                            <div style={{
                              "flex": "1",
                              "minWidth": "0",
                              "display": "flex",
                              "flexDirection": "column",
                              "gap": b?.listCard ? "3px" : "2px"
                            } as CSSProperties}>
                              {Boolean(it?.hasRowClick) && <>
                                <button type="button" onClick={it?.rowClick} className={["hbs-configuration-60"].filter(Boolean).join(' ')} style={{
                                  "display": "flex",
                                  "flexDirection": "column",
                                  "alignItems": "flex-start",
                                  "gap": b?.listCard ? "3px" : "2px",
                                  "minWidth": "0",
                                  "width": "100%",
                                  "cursor": "pointer",
                                  "textAlign": "left"
                                } as CSSProperties}>
                                  <span style={{
                                    "display": "flex",
                                    "alignItems": "center",
                                    "gap": b?.listCard ? "7px" : "5px",
                                    "maxWidth": "100%"
                                  } as CSSProperties}>
                                    <span style={{
                                      "fontSize": b?.listCard ? "13px" : "12.5px",
                                      "fontWeight": b?.listCard ? "500" : undefined,
                                      "color": "var(--text-primary)",
                                      "fontFamily": it?.titleFont,
                                      "overflow": "hidden",
                                      "textOverflow": "ellipsis",
                                      "whiteSpace": "nowrap"
                                    } as CSSProperties}>
                                      {it?.title}
                                    </span>
                                    {Boolean(it?.hasOrigin) && <>
                                      <span style={b?.listCard && !it?.codeOrigin ? {
                                        "flex": "none",
                                        "height": "17px",
                                        "lineHeight": "17px",
                                        "padding": "0 6px",
                                        "borderRadius": "5px",
                                        "background": "var(--surface-2)",
                                        "fontSize": "10.5px",
                                        "color": "var(--text-tertiary)",
                                        "whiteSpace": "nowrap"
                                      } as CSSProperties : {
                                        "fontSize": "11px",
                                        "color": "var(--text-faint)",
                                        "fontFamily": it?.codeOrigin ? "var(--font-mono)" : undefined,
                                        "minWidth": 0, "flex": it?.codeOrigin ? "0 1 auto" : "none", "overflow": "hidden", "textOverflow": "ellipsis",
                                        "whiteSpace": "nowrap"
                                      } as CSSProperties}>
                                        {it?.origin}
                                      </span>
                                    </>}
                                    {!b?.listCard && <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                                      "flex": "none"
                                    } as CSSProperties}>
                                      <path d="m9 18 6-6-6-6" />
                                    </svg>}
                                  </span>
                                  {Boolean(it?.sub) && <span style={{
                                    "fontSize": "11.5px",
                                    "color": b?.listCard ? "var(--text-secondary)" : "var(--text-faint)",
                                    "overflow": "hidden",
                                    "textOverflow": "ellipsis",
                                    "whiteSpace": "nowrap",
                                    "maxWidth": "100%"
                                  } as CSSProperties}>
                                    {it?.sub}
                                  </span>}
                                </button>
                              </>}
                              {Boolean(it?.plainTitle) && <>
                                <span style={{
                                  "display": "flex",
                                  "alignItems": "baseline",
                                  "gap": "6px",
                                  "maxWidth": "100%"
                                } as CSSProperties}>
                                  <span style={{
                                    "fontSize": b?.listCard ? "13px" : "12.5px",
                                    "fontWeight": b?.listCard ? "500" : undefined,
                                    "color": "var(--text-primary)",
                                    "fontFamily": it?.titleFont,
                                    "overflow": "hidden",
                                    "textOverflow": "ellipsis",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {it?.title}
                                  </span>
                                  {Boolean(it?.hasOrigin) && <>
                                    <span style={{
                                      "flex": "none",
                                      "fontSize": "11px",
                                      "color": "var(--text-faint)",
                                      "whiteSpace": "nowrap"
                                    } as CSSProperties}>
                                      {it?.origin}
                                    </span>
                                  </>}
                                </span>
                                {Boolean(it?.hasSub) && <>
                                  <span style={{
                                    "fontSize": "11.5px",
                                    "color": b?.listCard ? "var(--text-secondary)" : it?.subColor,
                                    "overflow": "hidden",
                                    "textOverflow": "ellipsis",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {it?.sub}
                                  </span>
                                </>}
                              </>}
                            </div>
                            {Boolean(it?.hasKey) && <>
                              <span style={{
                                "flex": "none",
                                "fontSize": "11.5px",
                                "whiteSpace": "nowrap",
                                "color": "var(--text-secondary)",
                                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                              } as CSSProperties}>
                                {it?.keyText}
                              </span>
                            </>}
                            {Boolean(it?.hasEye) && <>
                              <button type="button" aria-label={uiText("显示密钥")} data-hbs-tooltip={uiText("显示密钥")} onClick={it?.keyReveal} className={["hbs-configuration-61"].filter(Boolean).join(' ')} style={{
                                "flex": "none",
                                "width": "20px",
                                "height": "20px",
                                "margin": "0 -2px 0 -4px",
                                "borderRadius": "6px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": "center",
                                "cursor": "pointer",
                                "color": "var(--text-tertiary)"
                              } as CSSProperties}>
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z" />
                                  <circle cx="12" cy="12" r="3" />
                                </svg>
                              </button>
                            </>}
                            {Boolean(it?.hasMeta) && <>
                              <span style={{
                                "flex": "none",
                                "fontSize": "11.5px",
                                "whiteSpace": "nowrap",
                                "color": it?.metaColor,
                                "fontFamily": it?.metaFont
                              } as CSSProperties}>
                                {it?.meta}
                              </span>
                            </>}
                            {Boolean(it?.hasKeyEdit) && <>
                              <button type="button" onClick={it?.keyClick} aria-label={uiText("修改快捷键")} className={["hbs-configuration-62"].filter(Boolean).join(' ')} style={{
                                "flex": "none",
                                "height": "22px",
                                "padding": "0 6px",
                                "borderRadius": "5px",
                                "display": "flex",
                                "alignItems": "center",
                                "cursor": "pointer",
                                "whiteSpace": "nowrap",
                                "fontSize": "11.5px",
                                "fontFamily": it?.keyFont,
                                "color": it?.keyColor,
                                "border": "1px solid " + (it?.keyBorder ?? ''),
                                "boxShadow": it?.keyRing,
                                "background": "transparent"
                              } as CSSProperties}>
                                {it?.keyLabel}
                              </button>
                            </>}
                            {Boolean(it?.hasLink) && <>
                              <button type="button" onClick={it?.linkClick} className={["hbs-configuration-63"].filter(Boolean).join(' ')} style={{
                                "display": "inline-block",
                                "flex": "none",
                                "fontSize": "11.5px",
                                "color": "var(--accent)",
                                "cursor": "pointer",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {it?.linkText}
                              </button>
                            </>}
                            {Boolean(it?.hasHint) && <>
                              <span data-reveal="hint" style={{
                                "flex": "none",
                                "fontSize": "11px",
                                "color": "var(--text-faint)",
                                "whiteSpace": "nowrap",
                                "transition": "opacity 140ms ease"
                              } as CSSProperties}>
                                {it?.hint}
                              </span>
                            </>}
                            {Boolean(it?.hasToggle) && <>
                              <button type="button" role="switch" aria-checked={it?.on as React.AriaAttributes["aria-checked"]} aria-label={(it?.toggleLabel ?? it?.title) as React.AriaAttributes["aria-label"]} disabled={Boolean(it?.lockFlag)} data-hbs-tooltip={it?.lockWhy as string} aria-description={it?.lockWhy as string} onClick={it?.toggle} style={{
                                "flex": "none",
                                "width": "36px",
                                "height": "20px",
                                "borderRadius": "10px",
                                "background": it?.tBg,
                                "cursor": "pointer",
                                "padding": "2px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": it?.tJust,
                                "transition": "background-color 160ms ease"
                              } as CSSProperties}>
                                <div style={{
                                  "width": "16px",
                                  "height": "16px",
                                  "borderRadius": "50%",
                                  "background": "var(--accent-contrast)",
                                  "boxShadow": "var(--shadow)"
                                } as CSSProperties} />
                              </button>
                            </>}
                            {Boolean(it?.btns?.length) && <div data-reveal="row" style={{
                              "flex": "none",
                              "display": "flex",
                              "alignItems": "center",
                              "gap": "6px",
                              "opacity": it?.btnOpacity,
                              "transition": "opacity 140ms ease"
                            } as CSSProperties}>
                              {(it?.btns ?? []).map((bt, index38) => <Fragment key={index38}>
                                <button type="button" onClick={bt?.click} data-hbs-tooltip={bt?.title as React.ComponentProps<"button">["title"]} className={["hbs-configuration-64"].filter(Boolean).join(' ')} style={{
                                  "height": "28px",
                                  "padding": "0 12px",
                                  "borderRadius": "7px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "cursor": "pointer",
                                  "whiteSpace": "nowrap",
                                  "fontSize": "12px",
                                  "background": bt?.bg,
                                  "color": bt?.color,
                                  "border": bt?.border
                                } as CSSProperties}>
                                  {bt?.label}
                                </button>
                              </Fragment>)}
                            </div>}
                            {Boolean(b?.listCard && it?.hasRowClick && !it?.hasChev) && (
                              <button type="button" tabIndex={-1} aria-hidden="true" onClick={it?.rowClick} style={{
                                "flex": "none",
                                "width": "18px",
                                "height": "24px",
                                "marginLeft": "-4px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": "center",
                                "cursor": "pointer",
                                "color": "var(--text-faint)",
                                "background": "transparent"
                              } as CSSProperties}>
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="m9 18 6-6-6-6" />
                                </svg>
                              </button>
                            )}
                            {Boolean(it?.hasChev) && <>
                              <button type="button" aria-label={(it?.chevLabel ?? uiText('展开详情')) as React.AriaAttributes["aria-label"]} onClick={it?.chevClick} data-hbs-tooltip={(it?.chevLabel ?? uiText('展开详情')) as React.ComponentProps<"button">["title"]} aria-expanded={it?.chevExpanded as React.AriaAttributes["aria-expanded"]} className={["hbs-configuration-65"].filter(Boolean).join(' ')} style={{
                                "flex": "none",
                                "width": "24px",
                                "height": "24px",
                                "borderRadius": "7px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": "center",
                                "cursor": "pointer",
                                "color": "var(--text-tertiary)",
                                "transform": "rotate(" + (it?.chevRot ?? '') + ")",
                                "transition": "transform 160ms ease"
                              } as CSSProperties}>
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="m9 18 6-6-6-6" />
                                </svg>
                              </button>
                            </>}
                          </div>
                          {Boolean(it?.kvOpen) && <>
                            <div style={{
                              "margin": "2px 4px 12px 31px",
                              "padding": "11px 13px",
                              "borderRadius": "8px",
                              "background": "var(--surface-2)",
                              "display": "flex",
                              "flexDirection": "column",
                              "gap": "7px"
                            } as CSSProperties}>
                              {(it?.kvs ?? []).map((kv, index39) => <Fragment key={index39}>
                                <div style={{
                                  "display": "flex",
                                  "alignItems": "baseline",
                                  "gap": "12px",
                                  "flexWrap": "wrap"
                                } as CSSProperties}>
                                  <span style={{
                                    "flex": "none",
                                    "width": "56px",
                                    "fontSize": "11.5px",
                                    "color": "var(--text-tertiary)"
                                  } as CSSProperties}>
                                    {kv?.k}
                                  </span>
                                  <span style={{
                                    "fontSize": "11.5px",
                                    "color": "var(--text-secondary)",
                                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                                    "wordBreak": "break-all"
                                  } as CSSProperties}>
                                    {kv?.v}
                                  </span>
                                  {Boolean(kv?.hasNote) && <>
                                    <span style={{
                                      "fontSize": "11px",
                                      "color": "var(--text-faint)"
                                    } as CSSProperties}>
                                      {kv?.note}
                                    </span>
                                  </>}
                                </div>
                              </Fragment>)}
                            </div>
                          </>}
                          {Boolean(it?.expanded) && <>
                            <div style={{
                              "display": "flex",
                              "flexDirection": "column",
                              "gap": "12px",
                              "padding": "14px 4px 18px 37px",
                              "borderBottom": "1px solid var(--border-subtle)"
                            } as CSSProperties}>
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "12px"
                              } as CSSProperties}>
                                <span style={{
                                  "flex": "none",
                                  "width": "70px",
                                  "fontSize": "11.5px",
                                  "color": "var(--text-tertiary)"
                                } as CSSProperties}>
                                  {"API Key"}
                                </span>
                                <div style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "height": "30px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "gap": "6px",
                                  "padding": "0 5px 0 11px",
                                  "borderRadius": "7px",
                                  "background": "var(--surface-2)",
                                  "border": "1px solid var(--border-subtle)"
                                } as CSSProperties}>
                                  <span style={{
                                    "flex": "1",
                                    "minWidth": "0",
                                    "fontSize": "12px",
                                    "color": "var(--text-primary)",
                                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                                    "overflow": "hidden",
                                    "textOverflow": "ellipsis",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {it?.maskedKey}
                                  </span>
                                  <button type="button" aria-label={uiText("显示密钥")} onClick={it?.reveal} data-hbs-tooltip={uiText("显示密钥")} className={["hbs-configuration-66"].filter(Boolean).join(' ')} style={{
                                    "flex": "none",
                                    "width": "22px",
                                    "height": "22px",
                                    "borderRadius": "6px",
                                    "display": "flex",
                                    "alignItems": "center",
                                    "justifyContent": "center",
                                    "cursor": "pointer",
                                    "color": "var(--text-tertiary)"
                                  } as CSSProperties}>
                                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                                      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z" />
                                      <circle cx="12" cy="12" r="3" />
                                    </svg>
                                  </button>
                                </div>
                              </div>
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "12px"
                              } as CSSProperties}>
                                <span style={{
                                  "flex": "none",
                                  "width": "70px",
                                  "fontSize": "11.5px",
                                  "color": "var(--text-tertiary)"
                                } as CSSProperties}>
                                  {"Base URL"}
                                </span>
                                <input placeholder={it?.baseUrl as React.ComponentProps<"input">["placeholder"]} className={["hbs-configuration-67"].filter(Boolean).join(' ')} style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "height": "30px",
                                  "borderRadius": "7px",
                                  "background": "var(--surface-2)",
                                  "border": "1px solid var(--border-subtle)",
                                  "outline": "none",
                                  "padding": "0 11px",
                                  "fontSize": "12px",
                                  "color": "var(--text-primary)",
                                  "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                                } as CSSProperties} />
                              </div>
                              <div style={{
                                "display": "flex",
                                "alignItems": "flex-start",
                                "gap": "12px"
                              } as CSSProperties}>
                                <span style={{
                                  "flex": "none",
                                  "width": "70px",
                                  "fontSize": "11.5px",
                                  "color": "var(--text-tertiary)",
                                  "paddingTop": "6px"
                                } as CSSProperties}>
                                  {uiText("可用模型")}
                                </span>
                                <div style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "display": "flex",
                                  "flexWrap": "wrap",
                                  "gap": "6px"
                                } as CSSProperties}>
                                  {(it?.models ?? []).map((m, index40) => <Fragment key={index40}>
                                    <button type="button" onClick={m?.click} style={{
                                      "flex": "none",
                                      "height": "26px",
                                      "padding": "0 10px",
                                      "borderRadius": "7px",
                                      "display": "flex",
                                      "alignItems": "center",
                                      "gap": "5px",
                                      "cursor": "pointer",
                                      "whiteSpace": "nowrap",
                                      "fontSize": "11.5px",
                                      "background": m?.bg,
                                      "color": m?.color,
                                      "border": "1px solid " + (m?.bd ?? '')
                                    } as CSSProperties}>
                                      {Boolean(m?.on) && <>
                                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{
                                          "flex": "none"
                                        } as CSSProperties}>
                                          <path d="M20 6 9 17l-5-5" />
                                        </svg>
                                      </>}
                                      <span>
                                        {m?.name}
                                      </span>
                                    </button>
                                  </Fragment>)}
                                </div>
                              </div>
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "12px"
                              } as CSSProperties}>
                                <span style={{
                                  "flex": "none",
                                  "width": "70px"
                                } as CSSProperties} />
                                <button type="button" onClick={it?.removeCred} className={["hbs-configuration-68"].filter(Boolean).join(' ')} style={{
                                  "flex": "none",
                                  "height": "28px",
                                  "padding": "0 12px",
                                  "borderRadius": "7px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "cursor": "pointer",
                                  "whiteSpace": "nowrap",
                                  "fontSize": "12px",
                                  "background": "transparent",
                                  "color": "var(--danger)",
                                  "border": "1px solid var(--danger)"
                                } as CSSProperties}>
                                  {uiText("删除凭据")}
                                </button>
                              </div>
                            </div>
                          </>}
                        </div>
                      </Fragment>)}
                      {Boolean(b?.isEmpty) && <>
                        <div style={{
                          "display": "flex",
                          "alignItems": "center",
                          "justifyContent": "center",
                          "height": "140px",
                          "fontSize": "12.5px",
                          "color": "var(--text-faint)"
                        } as CSSProperties}>
                          {b?.emptyText}
                        </div>
                      </>}
                      {Boolean(b?.hasFooter) && <>
                        <div style={{
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "6px",
                          "marginTop": "6px"
                        } as CSSProperties}>
                          <button type="button" onClick={b?.footerClick} className={["hbs-configuration-69"].filter(Boolean).join(' ')} style={{
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "6px",
                            "height": "34px",
                            "padding": "0 8px",
                            "borderRadius": "7px",
                            "cursor": "pointer",
                            "fontSize": "12px",
                            "color": "var(--accent)",
                            "width": "fit-content"
                          } as CSSProperties}>
                            {Boolean(b?.footerPlus) && <>
                              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                                <path d="M5 12h14" />
                                <path d="M12 5v14" />
                              </svg>
                            </>}
                            <span>
                              {b?.footerLabel}
                            </span>
                          </button>
                          {Boolean(b?.hasFooterAlt) && <>
                            <button type="button" onClick={b?.footerAltClick} className={["hbs-configuration-70"].filter(Boolean).join(' ')} style={{
                              "display": "flex",
                              "alignItems": "center",
                              "height": "34px",
                              "padding": "0 8px",
                              "borderRadius": "7px",
                              "cursor": "pointer",
                              "fontSize": "12px",
                              "color": "var(--accent)",
                              "width": "fit-content"
                            } as CSSProperties}>
                              {b?.footerAlt}
                            </button>
                          </>}
                        </div>
                      </>}
                      {Boolean(b?.hasBottom) && <>
                        <div style={{
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "10px",
                          "marginTop": "14px",
                          "padding": "0 4px"
                        } as CSSProperties}>
                          <span style={{
                            "flex": "1",
                            "minWidth": "0",
                            "fontSize": "11.5px",
                            "color": "var(--text-faint)"
                          } as CSSProperties}>
                            {b?.bottomText}
                          </span>
                          {(b?.bottomBtns ?? []).map((bb, index41) => <Fragment key={index41}>
                            <button type="button" onClick={bb?.click} className={["hbs-configuration-71"].filter(Boolean).join(' ')} style={{
                              "flex": "none",
                              "height": "28px",
                              "padding": "0 12px",
                              "borderRadius": "7px",
                              "display": "flex",
                              "alignItems": "center",
                              "cursor": "pointer",
                              "whiteSpace": "nowrap",
                              "fontSize": "12px",
                              "background": bb?.bg,
                              "color": bb?.color,
                              "border": bb?.border
                            } as CSSProperties}>
                              {bb?.label}
                            </button>
                          </Fragment>)}
                        </div>
                      </>}
                    </div>
                  </>}
                  {Boolean(b?.isThemes) && <>
                    <div style={{
                      "display": "flex",
                      "flexDirection": "column",
                      "gap": "10px"
                    } as CSSProperties}>
                      {Boolean(values.v?.themeModes?.length) && (
                        <div style={{
                          "background": "var(--surface-1)",
                          "border": "1px solid var(--border-subtle)",
                          "borderRadius": "10px",
                          "padding": "10px 16px",
                          "minHeight": "62px",
                          "display": "flex",
                          "flexWrap": "wrap",
                          "alignItems": "center",
                          "justifyContent": "space-between",
                          "gap": "14px",
                          "boxSizing": "border-box"
                        } as CSSProperties}>
                          <span style={{
                            "fontSize": "12.5px",
                            "color": "var(--text-primary)"
                          } as CSSProperties}>
                            {uiText("模式")}
                          </span>
                          <div role="radiogroup" aria-label={uiText("模式")} style={{
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "8px",
                            "flexWrap": "wrap"
                          } as CSSProperties}>
                            {(values.v?.themeModes ?? []).map((mode, modeIdx) => (
                              <button
                                key={mode?.id ?? modeIdx}
                                type="button"
                                role="radio"
                                aria-checked={Boolean(mode?.active)}
                                aria-label={mode?.label}
                                data-hbs-tooltip={mode?.label}
                                data-hbs-tooltip-placement="top"
                                data-hbs-tooltip-delay="120"
                                onClick={mode?.pick}
                                className="hbs-theme-mode-btn"
                                style={{
                                  "width": "72px",
                                  "height": "46px",
                                  "padding": "2px",
                                  "borderRadius": "9px",
                                  "background": mode?.active ? "var(--accent-soft)" : "var(--surface-2)",
                                  "border": mode?.active ? "2px solid var(--accent)" : "1.5px solid var(--border-subtle)",
                                  "cursor": "pointer",
                                  "display": "flex",
                                  "boxSizing": "border-box",
                                  "transition": "border-color 140ms ease, background-color 140ms ease"
                                } as CSSProperties}
                              >
                                <ThemeModeThumbnail kind={mode?.id ?? "light"} />
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      <div style={{
                        "background": "var(--surface-1)",
                        "border": "1px solid var(--border-subtle)",
                        "borderRadius": "10px"
                      } as CSSProperties}>
                        {Boolean(values.v?.themeModeSplit?.enabled) && (
                          <div style={{
                            "display": "flex",
                            "flexWrap": "wrap",
                            "alignItems": "center",
                            "justifyContent": "space-between",
                            "gap": "12px",
                            "padding": "8px 16px",
                            "minHeight": "42px",
                            "borderBottom": "1px solid var(--border-subtle)"
                          } as CSSProperties}>
                            <span style={{
                              "fontSize": "12px",
                              "color": "var(--text-secondary)"
                            } as CSSProperties}>
                              {uiText("正在配置")}
                            </span>
                            <div role="tablist" aria-label={uiText("正在配置")} style={{
                              "display": "inline-flex",
                              "alignItems": "center",
                              "gap": "2px",
                              "padding": "2px",
                              "borderRadius": "8px",
                              "background": "var(--surface-2)"
                            } as CSSProperties}>
                              <button
                                type="button"
                                role="tab"
                                aria-selected={values.v?.themeModeSplit?.target !== "dark"}
                                onClick={values.v?.themeModeSplit?.pickLight}
                                className="hbs-configuration-41"
                                style={{
                                  "height": "24px",
                                  "padding": "0 10px",
                                  "borderRadius": "6px",
                                  "fontSize": "11.5px",
                                  "fontWeight": values.v?.themeModeSplit?.target !== "dark" ? "500" : "400",
                                  "color": values.v?.themeModeSplit?.target !== "dark" ? "var(--text-primary)" : "var(--text-tertiary)",
                                  "background": values.v?.themeModeSplit?.target !== "dark" ? "var(--surface-1)" : "transparent",
                                  "boxShadow": values.v?.themeModeSplit?.target !== "dark" ? "var(--shadow)" : "none",
                                  "cursor": "pointer"
                                } as CSSProperties}
                              >
                                {uiText("浅色模式")}
                              </button>
                              <button
                                type="button"
                                role="tab"
                                aria-selected={values.v?.themeModeSplit?.target === "dark"}
                                onClick={values.v?.themeModeSplit?.pickDark}
                                className="hbs-configuration-41"
                                style={{
                                  "height": "24px",
                                  "padding": "0 10px",
                                  "borderRadius": "6px",
                                  "fontSize": "11.5px",
                                  "fontWeight": values.v?.themeModeSplit?.target === "dark" ? "500" : "400",
                                  "color": values.v?.themeModeSplit?.target === "dark" ? "var(--text-primary)" : "var(--text-tertiary)",
                                  "background": values.v?.themeModeSplit?.target === "dark" ? "var(--surface-1)" : "transparent",
                                  "boxShadow": values.v?.themeModeSplit?.target === "dark" ? "var(--shadow)" : "none",
                                  "cursor": "pointer"
                                } as CSSProperties}
                              >
                                {uiText("深色模式")}
                              </button>
                            </div>
                          </div>
                        )}
                        <div
                          data-setting-key={b?.settingKey ?? "appearance.themePreset"}
                          tabIndex={-1}
                          aria-label={uiText("主题")}
                          style={{
                            "display": "flex",
                            "flexWrap": "wrap",
                            "alignItems": "center",
                            "justifyContent": "space-between",
                            "gap": "12px",
                            "padding": "9px 16px",
                            "minHeight": "46px",
                            "borderBottom": (values.v?.themeAccent || (values.v?.themeColorRows?.length ?? 0) > 0 || values.v?.themeFont) ? "1px solid var(--border-subtle)" : "none"
                          } as CSSProperties}
                        >
                          <span style={{
                            "fontSize": "12.5px",
                            "color": "var(--text-primary)"
                          } as CSSProperties}>
                            {uiText("主题")}
                          </span>
                          <div style={{
                            "flex": "none",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "6px"
                          } as CSSProperties}>
                            {Boolean(values.v?.themeSelect?.importClick) && (
                              <button
                                type="button"
                                aria-label={values.v?.themeSelect?.importLabel ?? uiText("导入主题配置")}
                                data-hbs-tooltip={values.v?.themeSelect?.importLabel ?? uiText("导入主题配置")}
                                data-hbs-tooltip-placement="top"
                                data-hbs-tooltip-delay="120"
                                onClick={values.v?.themeSelect?.importClick}
                                className="hbs-theme-icon-btn"
                                style={{
                                  "width": "28px",
                                  "height": "28px",
                                  "borderRadius": "7px",
                                  "display": "inline-flex",
                                  "alignItems": "center",
                                  "justifyContent": "center",
                                  "color": "var(--text-tertiary)",
                                  "background": "transparent",
                                  "cursor": "pointer"
                                } as CSSProperties}
                              >
                                <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                  <polyline points="7 10 12 15 17 10" />
                                  <line x1="12" y1="15" x2="12" y2="3" />
                                </svg>
                              </button>
                            )}
                            {Boolean(values.v?.themeSelect?.copyClick) && (
                              <button
                                type="button"
                                aria-label={values.v?.themeSelect?.copyLabel ?? uiText("复制主题配置")}
                                data-hbs-tooltip={values.v?.themeSelect?.copyLabel ?? uiText("复制主题配置")}
                                data-hbs-tooltip-placement="top"
                                data-hbs-tooltip-delay="120"
                                onClick={values.v?.themeSelect?.copyClick}
                                className="hbs-theme-icon-btn"
                                style={{
                                  "width": "28px",
                                  "height": "28px",
                                  "borderRadius": "7px",
                                  "display": "inline-flex",
                                  "alignItems": "center",
                                  "justifyContent": "center",
                                  "color": "var(--text-tertiary)",
                                  "background": "transparent",
                                  "cursor": "pointer"
                                } as CSSProperties}
                              >
                                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                                  <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                                  <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                                </svg>
                              </button>
                            )}
                            <div style={{ "position": "relative", "flex": "none" } as CSSProperties}>
                            <button
                              type="button"
                              aria-haspopup="listbox"
                              aria-expanded={Boolean(values.v?.themeSelect?.open)}
                              onClick={values.v?.themeSelect?.toggle}
                              className="hbs-theme-select-btn"
                              style={{
                                "height": "30px",
                                "minWidth": "152px",
                                "padding": "0 10px 0 5px",
                                "borderRadius": "999px",
                                "background": "var(--surface-2)",
                                "border": "1px solid var(--border-subtle)",
                                "display": "inline-flex",
                                "alignItems": "center",
                                "gap": "7px",
                                "cursor": "pointer",
                                "fontSize": "12px",
                                "color": "var(--text-primary)",
                                "whiteSpace": "nowrap",
                                "boxSizing": "border-box"
                              } as CSSProperties}
                            >
                              <ThemeBadgeIcon
                                bg={values.v?.themeSelect?.bg}
                                bd={values.v?.themeSelect?.bd}
                                fg={values.v?.themeSelect?.ac}
                                size={20}
                              />
                              <span style={{
                                "flex": "1",
                                "minWidth": "0",
                                "textAlign": "left",
                                "maxWidth": "190px",
                                "overflow": "hidden",
                                "textOverflow": "ellipsis"
                              } as CSSProperties}>
                                {values.v?.themeSelect?.label}
                              </span>
                              <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ "flex": "none" } as CSSProperties}>
                                <path d="m6 9 6 6 6-6" />
                              </svg>
                            </button>
                            {Boolean(values.v?.themeSelect?.open) && (
                              <AnchoredPopup align="end" onDismiss={values.v?.themeSelect?.close} role="listbox" aria-label={uiText("主题")} style={{
                                "position": "absolute",
                                "right": "0",
                                "top": "calc(100% + 5px)",
                                "minWidth": "210px",
                                "maxHeight": "280px",
                                "overflowY": "auto",
                                "background": "var(--surface-elevated)",
                                "borderRadius": "10px",
                                "border": "1px solid var(--border-subtle)",
                                "boxShadow": "var(--shadow-pop)",
                                "padding": "4px",
                                "zIndex": "95"
                              } as CSSProperties}>
                                {(values.v?.themeOptions ?? []).map((opt, optIdx) => (
                                  <button
                                    key={opt?.id ?? optIdx}
                                    type="button"
                                    role="option"
                                    aria-selected={Boolean(opt?.active)}
                                    onClick={opt?.pick}
                                    className="hbs-configuration-40"
                                    style={{
                                      "width": "100%",
                                      "display": "flex",
                                      "alignItems": "center",
                                      "gap": "8px",
                                      "height": "30px",
                                      "padding": "0 8px",
                                      "borderRadius": "7px",
                                      "cursor": "pointer",
                                      "fontSize": "12px",
                                      "fontWeight": opt?.active ? "500" : "400",
                                      "color": "var(--text-primary)",
                                      "background": opt?.active ? "var(--selected)" : "transparent",
                                      "textAlign": "left",
                                      "whiteSpace": "nowrap",
                                      "boxSizing": "border-box"
                                    } as CSSProperties}
                                  >
                                    <ThemeBadgeIcon bg={opt?.s1} bd={opt?.bd} fg={opt?.ac} size={18} />
                                    <span style={{
                                      "flex": "1",
                                      "minWidth": "0",
                                      "textAlign": "left",
                                      "overflow": "hidden",
                                      "textOverflow": "ellipsis"
                                    } as CSSProperties}>
                                      {opt?.name}
                                    </span>
                                    {Boolean(opt?.active) && (
                                      <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ "flex": "none" } as CSSProperties}>
                                        <path d="M20 6 9 17l-5-5" />
                                      </svg>
                                    )}
                                  </button>
                                ))}
                              </AnchoredPopup>
                            )}
                            </div>
                          </div>
                        </div>
                        {Boolean(values.v?.themeAccent) && (
                          <div
                            data-setting-key={values.v?.themeAccent?.settingKey ?? "appearance.colors.accentPrimary"}
                            tabIndex={-1}
                            aria-label={typeof values.v?.themeAccent?.label === "string" ? values.v.themeAccent.label : uiText("强调色")}
                            style={{
                              "display": "flex",
                              "flexWrap": "wrap",
                              "alignItems": "center",
                              "justifyContent": "space-between",
                              "gap": "12px",
                              "padding": "9px 16px",
                              "minHeight": "46px",
                              "borderBottom": ((values.v?.themeColorRows?.length ?? 0) > 0 || values.v?.themeFont) ? "1px solid var(--border-subtle)" : "none"
                            } as CSSProperties}
                          >
                            <div style={{
                              "flex": "1 1 140px",
                              "minWidth": "0",
                              "display": "flex",
                              "flexDirection": "column",
                              "gap": "2px"
                            } as CSSProperties}>
                              <span style={{
                                "fontSize": "12.5px",
                                "color": "var(--text-primary)"
                              } as CSSProperties}>
                                {values.v?.themeAccent?.label ?? uiText("强调色")}
                              </span>
                              {Boolean(values.v?.themeAccent?.desc) && (
                                <span style={{
                                  "fontSize": "11px",
                                  "color": "var(--text-tertiary)",
                                  "lineHeight": "1.45"
                                } as CSSProperties}>
                                  {values.v?.themeAccent?.desc}
                                </span>
                              )}
                            </div>
                            <div style={{
                              "flex": "none",
                              "display": "flex",
                              "alignItems": "center",
                              "gap": "6px"
                            } as CSSProperties}>
                              <div style={{ "position": "relative", "flex": "none" } as CSSProperties}>
                                <button
                                  type="button"
                                  aria-label={typeof values.v?.themeAccent?.label === "string" ? values.v.themeAccent.label : uiText("强调色")}
                                  aria-haspopup="listbox"
                                  aria-expanded={Boolean(values.v?.themeAccent?.open)}
                                  onClick={values.v?.themeAccent?.toggle}
                                  className="hbs-theme-select-btn"
                                  style={{
                                    "height": "30px",
                                    "padding": values.v?.themeAccent?.showSelectDot ? "0 10px 0 8px" : "0 10px 0 11px",
                                    "borderRadius": "999px",
                                    "background": "var(--surface-2)",
                                    "border": "1px solid var(--border-subtle)",
                                    "display": "inline-flex",
                                    "alignItems": "center",
                                    "gap": "7px",
                                    "cursor": "pointer",
                                    "fontSize": "12px",
                                    "color": "var(--text-primary)",
                                    "whiteSpace": "nowrap",
                                    "boxSizing": "border-box"
                                  } as CSSProperties}
                                >
                                  {Boolean(values.v?.themeAccent?.showSelectDot) && (
                                    <span aria-hidden="true" className="hbs-theme-color-dot" style={{
                                      "width": "13px",
                                      "height": "13px",
                                      "borderRadius": "50%",
                                      "background": values.v?.themeAccent?.selectDotColor ?? "var(--accent)",
                                      "border": "1px solid var(--border-subtle)",
                                      "boxSizing": "border-box",
                                      "flex": "none",
                                      "forcedColorAdjust": "none"
                                    } as CSSProperties} />
                                  )}
                                  <span>{values.v?.themeAccent?.selectLabel}</span>
                                  <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ "flex": "none" } as CSSProperties}>
                                    <path d="m6 9 6 6 6-6" />
                                  </svg>
                                </button>
                                {Boolean(values.v?.themeAccent?.open) && (
                                  <AnchoredPopup align="end" onDismiss={values.v?.themeAccent?.close} role="listbox" aria-label={uiText("强调色")} style={{
                                    "position": "absolute",
                                    "right": "0",
                                    "top": "calc(100% + 5px)",
                                    "minWidth": "190px",
                                    "background": "var(--surface-elevated)",
                                    "borderRadius": "10px",
                                    "border": "1px solid var(--border-subtle)",
                                    "boxShadow": "var(--shadow-pop)",
                                    "padding": "4px",
                                    "zIndex": "96"
                                  } as CSSProperties}>
                                    {(values.v?.themeAccent?.options ?? []).map((opt, optIdx) => (
                                      <button
                                        key={opt?.id ?? optIdx}
                                        type="button"
                                        role="option"
                                        aria-selected={Boolean(opt?.active)}
                                        onClick={opt?.pick}
                                        className="hbs-configuration-40"
                                        style={{
                                          "width": "100%",
                                          "display": "flex",
                                          "alignItems": "center",
                                          "gap": "9px",
                                          "height": "30px",
                                          "padding": "0 9px",
                                          "borderRadius": "7px",
                                          "cursor": "pointer",
                                          "fontSize": "12px",
                                          "fontWeight": opt?.active ? "500" : "400",
                                          "color": "var(--text-primary)",
                                          "background": opt?.active ? "var(--selected)" : "transparent",
                                          "textAlign": "left",
                                          "whiteSpace": "nowrap",
                                          "boxSizing": "border-box"
                                        } as CSSProperties}
                                      >
                                        {opt?.hasDot ? (
                                          <span aria-hidden="true" className="hbs-theme-color-dot" style={{
                                            "width": "13px",
                                            "height": "13px",
                                            "borderRadius": "50%",
                                            "background": opt?.dotColor ?? "var(--accent)",
                                            "border": "1px solid var(--border-subtle)",
                                            "boxSizing": "border-box",
                                            "flex": "none",
                                            "forcedColorAdjust": "none"
                                          } as CSSProperties} />
                                        ) : null}
                                        <span style={{
                                          "flex": "1",
                                          "minWidth": "0",
                                          "textAlign": "left"
                                        } as CSSProperties}>
                                          {opt?.label}
                                        </span>
                                        {Boolean(opt?.active) && (
                                          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ "flex": "none" } as CSSProperties}>
                                            <path d="M20 6 9 17l-5-5" />
                                          </svg>
                                        )}
                                      </button>
                                    ))}
                                  </AnchoredPopup>
                                )}
                              </div>
                              {Boolean(values.v?.themeAccent?.customPill) && (
                                <ThemeColorPillControl
                                  inputLabel={values.v?.themeAccent?.customPill?.inputLabel}
                                  pickerLabel={values.v?.themeAccent?.customPill?.pickerLabel}
                                  swatchColor={values.v?.themeAccent?.customPill?.swatchColor}
                                  pickerHex={values.v?.themeAccent?.customPill?.pickerHex}
                                  dval={values.v?.themeAccent?.customPill?.dval}
                                  inputW={values.v?.themeAccent?.customPill?.inputW}
                                  locked={values.v?.themeAccent?.customPill?.locked}
                                  pickerOpen={values.v?.themeAccent?.customPill?.pickerOpen}
                                  pickerToggle={values.v?.themeAccent?.customPill?.pickerToggle}
                                  pickerClose={values.v?.themeAccent?.customPill?.pickerClose}
                                  previewHex={values.v?.themeAccent?.customPill?.previewHex}
                                  commitHex={values.v?.themeAccent?.customPill?.commitHex}
                                  input={values.v?.themeAccent?.customPill?.input}
                                  blur={values.v?.themeAccent?.customPill?.blur}
                                  keyDown={values.v?.themeAccent?.customPill?.keyDown}
                                  svLabel={uiText("饱和度与明度")}
                                  hueLabel={uiText("色相")}
                                />
                              )}
                            </div>
                          </div>
                        )}
                        {(values.v?.themeColorRows ?? []).map((row, rowIdx, arr) => (
                          <ThemeColorOverrideRow
                            key={row?.settingKey ?? rowIdx}
                            row={row}
                            isLast={rowIdx === arr.length - 1 && !values.v?.themeFont}
                            svLabel={uiText("饱和度与明度")}
                            hueLabel={uiText("色相")}
                          />
                        ))}
                        {Boolean(values.v?.themeFont) && (
                          <div
                            data-setting-key={values.v?.themeFont?.settingKey ?? "appearance.uiFontFamily"}
                            tabIndex={-1}
                            aria-label={typeof values.v?.themeFont?.label === "string" ? values.v.themeFont.label : uiText("界面字体")}
                            style={{
                              "display": "flex",
                              "flexWrap": "wrap",
                              "alignItems": "center",
                              "justifyContent": "space-between",
                              "gap": "12px",
                              "padding": "9px 16px",
                              "minHeight": "46px"
                            } as CSSProperties}
                          >
                            <span style={{
                              "fontSize": "12.5px",
                              "color": "var(--text-primary)"
                            } as CSSProperties}>
                              {values.v?.themeFont?.label ?? uiText("界面字体")}
                            </span>
                            <div style={{ "position": "relative", "flex": "none" } as CSSProperties}>
                              <button
                                type="button"
                                aria-label={typeof values.v?.themeFont?.label === "string" ? values.v.themeFont.label : uiText("界面字体")}
                                aria-haspopup="listbox"
                                aria-expanded={Boolean(values.v?.themeFont?.open)}
                                onClick={values.v?.themeFont?.toggle}
                                className="hbs-theme-select-btn"
                                style={{
                                  "height": "30px",
                                  "maxWidth": "240px",
                                  "padding": "0 10px 0 11px",
                                  "borderRadius": "999px",
                                  "background": "var(--surface-2)",
                                  "border": "1px solid var(--border-subtle)",
                                  "display": "inline-flex",
                                  "alignItems": "center",
                                  "gap": "6px",
                                  "cursor": "pointer",
                                  "fontSize": "12px",
                                  "color": "var(--text-primary)",
                                  "whiteSpace": "nowrap",
                                  "boxSizing": "border-box"
                                } as CSSProperties}
                              >
                                <span style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "overflow": "hidden",
                                  "textOverflow": "ellipsis",
                                  "textAlign": "left"
                                } as CSSProperties}>
                                  {values.v?.themeFont?.valueLabel}
                                </span>
                                <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ "flex": "none" } as CSSProperties}>
                                  <path d="m6 9 6 6 6-6" />
                                </svg>
                              </button>
                              {Boolean(values.v?.themeFont?.open) && (
                                <AnchoredPopup align="end" onDismiss={values.v?.themeFont?.close} role="listbox" aria-label={uiText("界面字体")} style={{
                                  "position": "absolute",
                                  "right": "0",
                                  "top": "calc(100% + 5px)",
                                  "minWidth": "224px",
                                  "maxHeight": "284px",
                                  "overflowY": "auto",
                                  "background": "var(--surface-elevated)",
                                  "borderRadius": "10px",
                                  "border": "1px solid var(--border-subtle)",
                                  "boxShadow": "var(--shadow-pop)",
                                  "padding": "4px",
                                  "zIndex": "95"
                                } as CSSProperties}>
                                  {values.v?.themeFont?.systemOption && (
                                    <div style={{
                                      "paddingBottom": (values.v?.themeFont?.options?.length ?? 0) > 0 ? "4px" : "0",
                                      "marginBottom": (values.v?.themeFont?.options?.length ?? 0) > 0 ? "4px" : "0",
                                      "borderBottom": (values.v?.themeFont?.options?.length ?? 0) > 0 ? "1px solid var(--border-subtle)" : "none"
                                    } as CSSProperties}>
                                      <button
                                        type="button"
                                        role="option"
                                        aria-selected={Boolean(values.v.themeFont.systemOption.active)}
                                        onClick={values.v.themeFont.systemOption.pick}
                                        className="hbs-configuration-40"
                                        style={{
                                          "width": "100%",
                                          "display": "flex",
                                          "alignItems": "center",
                                          "gap": "8px",
                                          "height": "30px",
                                          "padding": "0 9px",
                                          "borderRadius": "7px",
                                          "cursor": "pointer",
                                          "fontSize": "12px",
                                          "fontWeight": values.v.themeFont.systemOption.active ? "500" : "400",
                                          "color": "var(--text-primary)",
                                          "background": values.v.themeFont.systemOption.active ? "var(--selected)" : "transparent",
                                          "textAlign": "left",
                                          "whiteSpace": "nowrap",
                                          "boxSizing": "border-box"
                                        } as CSSProperties}
                                      >
                                        <span style={{ "flex": "1", "minWidth": "0", "textAlign": "left" } as CSSProperties}>
                                          {values.v.themeFont.systemOption.label}
                                        </span>
                                        {Boolean(values.v.themeFont.systemOption.active) && (
                                          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ "flex": "none" } as CSSProperties}>
                                            <path d="M20 6 9 17l-5-5" />
                                          </svg>
                                        )}
                                      </button>
                                    </div>
                                  )}
                                  {(values.v?.themeFont?.options ?? []).map((opt, optIdx) => (
                                    <button
                                      key={opt?.family ?? optIdx}
                                      type="button"
                                      role="option"
                                      aria-selected={Boolean(opt?.active)}
                                      onClick={opt?.pick}
                                      className="hbs-configuration-40"
                                      style={{
                                        "width": "100%",
                                        "display": "flex",
                                        "alignItems": "center",
                                        "gap": "8px",
                                        "height": "30px",
                                        "padding": "0 9px",
                                        "borderRadius": "7px",
                                        "cursor": "pointer",
                                        "fontSize": "12px",
                                        "fontWeight": opt?.active ? "500" : "400",
                                        "color": "var(--text-primary)",
                                        "background": opt?.active ? "var(--selected)" : "transparent",
                                        "textAlign": "left",
                                        "whiteSpace": "nowrap",
                                        "boxSizing": "border-box"
                                      } as CSSProperties}
                                    >
                                      <span style={{
                                        "flex": "1",
                                        "minWidth": "0",
                                        "textAlign": "left",
                                        "overflow": "hidden",
                                        "textOverflow": "ellipsis",
                                        "fontFamily": opt?.family ? `${JSON.stringify(opt.family)}, var(--font-family)` : undefined
                                      } as CSSProperties}>
                                        {opt?.family}
                                      </span>
                                      {Boolean(opt?.active) && (
                                        <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ "flex": "none" } as CSSProperties}>
                                          <path d="M20 6 9 17l-5-5" />
                                        </svg>
                                      )}
                                    </button>
                                  ))}
                                </AnchoredPopup>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                      {!hasExplicitThemeFooter && renderThemeFooter()}
                    </div>
                  </>}
                  {Boolean(b?.isThemeFooter) && renderThemeFooter()}
                  {Boolean(b?.isPlaceholder) && <>
                    <div style={{
                      "display": "flex",
                      "flexDirection": "column",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "gap": "12px",
                      "minHeight": "320px"
                    } as CSSProperties}>
                      <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <path d={b?.p1 as React.ComponentProps<"path">["d"]} />
                        <path d={b?.p2 as React.ComponentProps<"path">["d"]} />
                      </svg>
                      <span style={{
                        "fontSize": "13px",
                        "color": "var(--text-secondary)"
                      } as CSSProperties}>
                        {b?.line1}
                      </span>
                      <span style={{
                        "fontSize": "11.5px",
                        "color": "var(--text-faint)"
                      } as CSSProperties}>
                        {b?.line2}
                      </span>
                    </div>
                  </>}
                  {Boolean(b?.isTopBar) && <>
                    <div className={b?.responsiveTopbar ? "hbs-configuration-responsive-toolbar" : undefined} style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "8px",
                      "padding": "0 4px 8px"
                    } as CSSProperties}>
                      <span style={{
                        "flex": "none",
                        "fontSize": "11px",
                        "fontWeight": "500",
                        "color": "var(--text-tertiary)",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {b?.title}
                      </span>
                      {Boolean(b?.hasSearch) && <>
                        <SearchField type="text" shellClassName="hbs-config-search hbs-config-tools-search" value={String(b?.searchVal ?? "")} onValueChange={value => b?.searchInput?.(value)} placeholder={b?.searchPh as string} aria-label={b?.searchPh as string} />
                      </>}
                      {(b?.filters ?? []).map((ft, index43) => <Fragment key={index43}>
                        <div style={{
                          "position": "relative",
                          "flex": "none"
                        } as CSSProperties}>
                          <button type="button" aria-expanded={ft?.open as React.AriaAttributes["aria-expanded"]} title={String(ft?.value ?? "")} onClick={ft?.toggle} className={["hbs-configuration-74"].filter(Boolean).join(' ')} style={{
                            "height": "28px",
                            "padding": "0 8px 0 10px",
                            "borderRadius": "8px",
                            "border": "1px solid var(--border-subtle)",
                            "background": "var(--surface-2)",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "5px",
                            "cursor": "pointer"
                          } as CSSProperties}>
                            <span style={{
                              "fontSize": "12px",
                              "color": "var(--text-tertiary)",
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              {ft?.label}
                            </span>
                            <span style={{
                              "fontSize": "12px",
                              "color": "var(--text-primary)",
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              {ft?.value}
                            </span>
                            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{
                              "flex": "none"
                            } as CSSProperties}>
                              <path d="m6 9 6 6 6-6" />
                            </svg>
                          </button>
                          {Boolean(ft?.open) && <>
                            <AnchoredPopup onDismiss={ft?.close} role="menu" style={{
                              "position": "absolute",
                              "left": "0",
                              "top": "32px",
                              "width": "132px",
                              "background": "var(--surface-elevated)",
                              "border": "1px solid var(--border-subtle)",
                              "borderRadius": "9px",
                              "boxShadow": "var(--shadow-pop)",
                              "padding": "4px",
                              "zIndex": "8"
                            } as CSSProperties}>
                              {(ft?.options ?? []).map((fo, index44) => <Fragment key={index44}>
                                <button type="button" onClick={fo?.click} className={["hbs-configuration-75"].filter(Boolean).join(' ')} style={{
                                  "display": "flex",
                                  "alignItems": "center",
                                  "gap": "6px",
                                  "width": "100%",
                                  "height": "26px",
                                  "padding": "0 8px",
                                  "borderRadius": "6px",
                                  "cursor": "pointer",
                                  "fontSize": "11.5px",
                                  "color": "var(--text-primary)",
                                  "background": fo?.bg
                                } as CSSProperties}>
                                  <span style={{
                                    "flex": "1",
                                    "minWidth": "0",
                                    "textAlign": "left",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {fo?.name}
                                  </span>
                                  {Boolean(fo?.active) && <>
                                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{
                                      "flex": "none"
                                    } as CSSProperties}>
                                      <path d="M20 6 9 17l-5-5" />
                                    </svg>
                                  </>}
                                </button>
                              </Fragment>)}
                            </AnchoredPopup>
                          </>}
                        </div>
                      </Fragment>)}
                      <span style={{
                        "flex": "1",
                        "minWidth": "0",
                        "textAlign": "right",
                        "fontSize": "12px",
                        "color": "var(--text-secondary)"
                      } as CSSProperties}>
                        {b?.topText}
                      </span>
                      {(b?.topLinks ?? []).map((tl, index45) => <Fragment key={index45}>
                        <button type="button" onClick={tl?.click} className={["hbs-configuration-76"].filter(Boolean).join(' ')} style={{
                          "display": "inline-block",
                          "flex": "none",
                          "fontSize": "12px",
                          "color": "var(--accent)",
                          "cursor": "pointer",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {tl?.label}
                        </button>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isAgentHead) && <>
                    <div style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "14px",
                      "padding": "0 2px"
                    } as CSSProperties}>
                      <div style={{
                        "position": "relative",
                        "flex": "none"
                      } as CSSProperties}>
                        <button type="button" onClick={b?.markClick} data-hbs-tooltip={uiText("更换标记")} aria-label={uiText("更换标记颜色")} style={{
                          "display": "block",
                          "width": "40px",
                          "height": "40px",
                          "borderRadius": "11px",
                          "cursor": "pointer",
                          "background": b?.headMark
                        } as CSSProperties} />
                        {Boolean(b?.swatchOpen) && <>
                          <AnchoredPopup style={{
                            "position": "absolute",
                            "left": "0",
                            "top": "46px",
                            "zIndex": "95",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "8px",
                            "padding": "9px",
                            "borderRadius": "11px",
                            "background": "var(--surface-elevated)",
                            "border": "1px solid var(--border-subtle)",
                            "boxShadow": "var(--shadow-pop)"
                          } as CSSProperties}>
                            {(b?.swatches ?? []).map((sm, index46) => <Fragment key={index46}>
                              <button type="button" onClick={sm?.click} data-hbs-tooltip={sm?.title as React.ComponentProps<"button">["title"]} aria-label={sm?.title as React.AriaAttributes["aria-label"]} style={{
                                "display": "block",
                                "width": "22px",
                                "height": "22px",
                                "borderRadius": "7px",
                                "cursor": "pointer",
                                "background": sm?.color,
                                "border": "1.5px solid " + (sm?.bd ?? ''),
                                "boxShadow": sm?.ring
                              } as CSSProperties} />
                            </Fragment>)}
                          </AnchoredPopup>
                        </>}
                      </div>
                      <div style={{
                        "flex": "1",
                        "minWidth": "0",
                        "display": "flex",
                        "flexDirection": "column",
                        "gap": "4px",
                        "alignItems": "flex-start"
                      } as CSSProperties}>
                        {Boolean(b?.nameStatic) && <>
                          <button type="button" onClick={b?.nameClick} data-hbs-tooltip={uiText("点击重命名")} className={["hbs-configuration-77"].filter(Boolean).join(' ')} style={{
                            "display": "block",
                            "margin": "0 -7px",
                            "padding": "0 7px",
                            "borderRadius": "6px",
                            "fontSize": "15px",
                            "fontWeight": "600",
                            "color": "var(--text-primary)",
                            "textAlign": "left",
                            "cursor": "text"
                          } as CSSProperties}>
                            {b?.headName}
                          </button>
                        </>}
                        {Boolean(b?.nameEdit) && <>
                          <input autoFocus={true as React.ComponentProps<"input">["autoFocus"]} defaultValue={b?.headName as React.ComponentProps<"input">["defaultValue"]} onChange={b?.nameChange} onBlur={b?.editDone} style={{
                            "width": "240px",
                            "height": "30px",
                            "margin": "-3px 0",
                            "borderRadius": "7px",
                            "background": "var(--surface-2)",
                            "border": "1px solid var(--border-strong)",
                            "outline": "none",
                            "padding": "0 9px",
                            "fontSize": "15px",
                            "fontWeight": "600",
                            "color": "var(--text-primary)",
                            "fontFamily": "inherit"
                          } as CSSProperties} />
                        </>}
                        {Boolean(b?.tagStatic) && <>
                          <button type="button" onClick={b?.tagClick} data-hbs-tooltip={uiText("点击编辑一句话定位")} className={["hbs-configuration-78"].filter(Boolean).join(' ')} style={{
                            "display": "block",
                            "margin": "0 -7px",
                            "padding": "0 7px",
                            "borderRadius": "6px",
                            "fontSize": "12px",
                            "color": "var(--text-tertiary)",
                            "textAlign": "left",
                            "cursor": "text"
                          } as CSSProperties}>
                            {b?.headTag}
                          </button>
                        </>}
                        {Boolean(b?.tagEdit) && <>
                          <input autoFocus={true as React.ComponentProps<"input">["autoFocus"]} defaultValue={b?.headTag as React.ComponentProps<"input">["defaultValue"]} onChange={b?.tagChange} onBlur={b?.editDone} style={{
                            "width": "300px",
                            "height": "26px",
                            "margin": "-2px 0",
                            "borderRadius": "7px",
                            "background": "var(--surface-2)",
                            "border": "1px solid var(--border-strong)",
                            "outline": "none",
                            "padding": "0 9px",
                            "fontSize": "12px",
                            "color": "var(--text-primary)",
                            "fontFamily": "inherit"
                          } as CSSProperties} />
                        </>}
                      </div>
                    </div>
                  </>}
                  {Boolean(b?.isTriple) && <>
                    <div style={{
                      "display": "grid",
                      "gridTemplateColumns": "repeat(auto-fit,minmax(168px,1fr))",
                      "gap": "12px"
                    } as CSSProperties}>
                      {(b?.triple ?? []).map((tc, index47) => <Fragment key={index47}>
                        <div style={{
                          "display": "flex",
                          "flexDirection": "column",
                          "gap": "6px",
                          "background": "var(--surface-1)",
                          "border": "1px solid var(--border-subtle)",
                          "borderRadius": "10px",
                          "padding": "13px 14px 11px"
                        } as CSSProperties}>
                          <span style={{
                            "fontSize": "11px",
                            "color": "var(--text-tertiary)"
                          } as CSSProperties}>
                            {tc?.title}
                          </span>
                          <span style={{
                            "fontSize": "13px",
                            "color": "var(--text-primary)",
                            "textWrap": "pretty"
                          } as CSSProperties}>
                            {tc?.main}
                          </span>
                          <span style={{
                            "fontSize": "11.5px",
                            "color": "var(--text-secondary)",
                            "lineHeight": "1.5",
                            "textWrap": "pretty"
                          } as CSSProperties}>
                            {tc?.sub}
                          </span>
                          {Boolean(tc?.hasSub2) && <>
                            <span style={{
                              "fontSize": "11.5px",
                              "color": "var(--text-secondary)",
                              "lineHeight": "1.5"
                            } as CSSProperties}>
                              {tc?.sub2}
                            </span>
                          </>}
                          <div style={{
                            "flex": "1",
                            "minHeight": "8px"
                          } as CSSProperties} />
                          <button type="button" onClick={tc?.click} className={["hbs-configuration-79"].filter(Boolean).join(' ')} style={{
                            "alignSelf": "flex-end",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "2px",
                            "fontSize": "11.5px",
                            "color": "var(--accent)",
                            "cursor": "pointer"
                          } as CSSProperties}>
                            <span>
                              {uiText("配置")}
                            </span>
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                              <path d="m9 18 6-6-6-6" />
                            </svg>
                          </button>
                        </div>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isModList) && <>
                    <div>
                      {(b?.mods ?? []).map((m, index48) => <Fragment key={index48}>
                        <div>
                          <div role="button" tabIndex={0} onClick={m?.chevClick} className={["hbs-configuration-80"].filter(Boolean).join(' ')} style={{
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "10px",
                            "padding": "11px 4px",
                            "borderBottom": "1px solid var(--border-subtle)",
                            "minHeight": "44px",
                            "cursor": "pointer"
                          } as CSSProperties}>
                            <span style={{
                              "flex": "none",
                              "maxWidth": "44%",
                              "fontSize": "12.5px",
                              "color": "var(--text-primary)",
                              "whiteSpace": "nowrap",
                              "overflow": "hidden",
                              "textOverflow": "ellipsis"
                            } as CSSProperties}>
                              {m?.name}
                            </span>
                            {Boolean(m?.hasSrc) && <>
                              <span style={{
                                "flex": "0 1 auto",
                                "minWidth": "0",
                                "fontSize": "11.5px",
                                "color": "var(--text-faint)",
                                "whiteSpace": "nowrap",
                                "overflow": "hidden",
                                "textOverflow": "ellipsis"
                              } as CSSProperties}>
                                {m?.srcText}
                              </span>
                            </>}
                            {Boolean(m?.hasSrcLink) && <>
                              <button type="button" onClick={m?.srcClick} className={["hbs-configuration-81"].filter(Boolean).join(' ')} style={{
                                "display": "inline-block",
                                "flex": "0 1 auto",
                                "minWidth": "0",
                                "fontSize": "11.5px",
                                "color": "var(--text-secondary)",
                                "cursor": "pointer",
                                "whiteSpace": "nowrap",
                                "overflow": "hidden",
                                "textOverflow": "ellipsis"
                              } as CSSProperties}>
                                {m?.srcText}
                              </button>
                            </>}
                            {Boolean(m?.sync) && <>
                              <span title={uiText("内容变化时自动同步")} style={{
                                "flex": "none",
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "4px",
                                "height": "16px",
                                "padding": "0 6px",
                                "borderRadius": "8px",
                                "background": "var(--accent-soft)",
                                "fontSize": "10.5px",
                                "color": "var(--accent)",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
                                  <path d="M21 3v5h-5" />
                                </svg>
                                <span>
                                  {uiText("自动同步")}
                                </span>
                              </span>
                            </>}
                            <div style={{
                              "flex": "1",
                              "minWidth": "6px"
                            } as CSSProperties} />
                            {Boolean(m?.hasStatus) && <>
                              <span style={{
                                "flex": "none",
                                "fontSize": "11.5px",
                                "color": m?.statusColor,
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {m?.status}
                              </span>
                            </>}
                            <span style={{
                              "flex": "none",
                              "minWidth": "62px",
                              "textAlign": "right",
                              "fontSize": "11.5px",
                              "color": "var(--text-secondary)",
                              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              {m?.tok}
                            </span>
                            <button type="button" aria-label={uiText("展开模块")} data-hbs-tooltip={uiText("展开")} onClick={m?.chevClick} className={["hbs-configuration-82"].filter(Boolean).join(' ')} style={{
                              "flex": "none",
                              "width": "22px",
                              "height": "22px",
                              "borderRadius": "6px",
                              "display": "flex",
                              "alignItems": "center",
                              "justifyContent": "center",
                              "cursor": "pointer",
                              "color": "var(--text-tertiary)",
                              "transform": "rotate(" + (m?.chevRot ?? '') + ")",
                              "transition": "transform 160ms ease"
                            } as CSSProperties}>
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                                <path d="m9 18 6-6-6-6" />
                              </svg>
                            </button>
                          </div>
                          {Boolean(m?.viewOpen) && <>
                            <div style={{
                              "display": "flex",
                              "flexDirection": "column",
                              "gap": "9px",
                              "padding": "11px 4px 15px",
                              "borderBottom": "1px solid var(--border-subtle)"
                            } as CSSProperties}>
                              {Boolean(m?.hasBody) && <>
                                <div style={{
                                  "borderRadius": "8px",
                                  "background": "var(--code-bg)",
                                  "padding": "11px 13px",
                                  "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                                  "fontSize": "12px",
                                  "lineHeight": "1.75",
                                  "color": "var(--text-secondary)",
                                  "whiteSpace": "pre-wrap",
                                  "overflowWrap": "anywhere"
                                } as CSSProperties}>
                                  {m?.body}
                                </div>
                              </>}
                              {Boolean(m?.hasMore) && <>
                                <button type="button" onClick={m?.moreClick} className={["hbs-configuration-83"].filter(Boolean).join(' ')} style={{
                                  "display": "inline-block",
                                  "width": "fit-content",
                                  "fontSize": "11.5px",
                                  "color": "var(--accent)",
                                  "cursor": "pointer"
                                } as CSSProperties}>
                                  {m?.moreLabel}
                                </button>
                              </>}
                              {Boolean(m?.hasManifest) && <>
                                <div style={{
                                  "display": "flex",
                                  "flexDirection": "column"
                                } as CSSProperties}>
                                  {(m?.manifest ?? []).map((mf, index49) => <Fragment key={index49}>
                                    <div style={{
                                      "display": "flex",
                                      "alignItems": "center",
                                      "gap": "12px",
                                      "height": "26px",
                                      "padding": "0 2px",
                                      "borderBottom": "1px solid var(--border-subtle)"
                                    } as CSSProperties}>
                                      <span style={{
                                        "flex": "none",
                                        "width": "56px",
                                        "fontSize": "11px",
                                        "color": "var(--text-tertiary)"
                                      } as CSSProperties}>
                                        {mf?.layer}
                                      </span>
                                      <span style={{
                                        "flex": "1",
                                        "minWidth": "0",
                                        "fontSize": "12px",
                                        "color": "var(--text-primary)",
                                        "whiteSpace": "nowrap",
                                        "overflow": "hidden",
                                        "textOverflow": "ellipsis"
                                      } as CSSProperties}>
                                        {mf?.name}
                                      </span>
                                      <span style={{
                                        "flex": "none",
                                        "fontSize": "11.5px",
                                        "color": "var(--text-secondary)",
                                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                                      } as CSSProperties}>
                                        {mf?.tok}
                                      </span>
                                    </div>
                                  </Fragment>)}
                                  {Boolean(m?.hasManifestMore) && <>
                                    <div style={{
                                      "display": "flex",
                                      "alignItems": "center",
                                      "height": "26px",
                                      "padding": "0 2px",
                                      "fontSize": "11.5px",
                                      "color": "var(--text-faint)"
                                    } as CSSProperties}>
                                      {m?.manifestMore}
                                    </div>
                                  </>}
                                </div>
                              </>}
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "4px"
                              } as CSSProperties}>
                                {(m?.acts ?? []).map((ac2, index50) => <Fragment key={index50}>
                                  <button type="button" onClick={ac2?.click} className={["hbs-configuration-84"].filter(Boolean).join(' ')} style={{
                                    "height": "26px",
                                    "padding": "0 10px",
                                    "borderRadius": "7px",
                                    "display": "flex",
                                    "alignItems": "center",
                                    "cursor": "pointer",
                                    "whiteSpace": "nowrap",
                                    "fontSize": "11.5px",
                                    "color": ac2?.color
                                  } as CSSProperties}>
                                    {ac2?.label}
                                  </button>
                                </Fragment>)}
                              </div>
                            </div>
                          </>}
                          {Boolean(m?.editing) && <>
                            <div style={{
                              "display": "flex",
                              "flexDirection": "column",
                              "gap": "10px",
                              "padding": "12px 4px 16px",
                              "borderBottom": "1px solid var(--border-subtle)"
                            } as CSSProperties}>
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "10px"
                              } as CSSProperties}>
                                <input defaultValue={m?.editName as React.ComponentProps<"input">["defaultValue"]} onChange={m?.nameChange} placeholder={uiText("模块名称")} className={["hbs-configuration-85"].filter(Boolean).join(' ')} style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "height": "30px",
                                  "borderRadius": "7px",
                                  "background": "var(--surface-2)",
                                  "border": "1px solid var(--border-subtle)",
                                  "outline": "none",
                                  "padding": "0 11px",
                                  "fontSize": "12px",
                                  "color": "var(--text-primary)",
                                  "fontFamily": "inherit"
                                } as CSSProperties} />
                                <div style={{
                                  "position": "relative",
                                  "flex": "none"
                                } as CSSProperties}>
                                  <button type="button" onClick={m?.layerClick} className={["hbs-configuration-86"].filter(Boolean).join(' ')} style={{
                                    "height": "30px",
                                    "display": "flex",
                                    "alignItems": "center",
                                    "gap": "8px",
                                    "padding": "0 9px 0 11px",
                                    "borderRadius": "7px",
                                    "background": "var(--surface-2)",
                                    "border": "1px solid var(--border-subtle)",
                                    "cursor": "pointer",
                                    "fontSize": "12px",
                                    "color": "var(--text-primary)",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    <span>
                                      {m?.editLayer}
                                    </span>
                                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                                      "flex": "none"
                                    } as CSSProperties}>
                                      <path d="m6 9 6 6 6-6" />
                                    </svg>
                                  </button>
                                  {Boolean(m?.layerOpen) && <>
                                    <AnchoredPopup style={{
                                      "position": "absolute",
                                      "right": "0",
                                      "top": "34px",
                                      "minWidth": "132px",
                                      "background": "var(--surface-elevated)",
                                      "borderRadius": "9px",
                                      "border": "1px solid var(--border-subtle)",
                                      "boxShadow": "var(--shadow-pop)",
                                      "padding": "4px",
                                      "zIndex": "95"
                                    } as CSSProperties}>
                                      {(m?.layerOptions ?? []).map((lo, index51) => <Fragment key={index51}>
                                        <button type="button" onClick={lo?.click} className={["hbs-configuration-87"].filter(Boolean).join(' ')} style={{
                                          "width": "100%",
                                          "display": "flex",
                                          "alignItems": "center",
                                          "height": "28px",
                                          "padding": "0 9px",
                                          "borderRadius": "6px",
                                          "cursor": "pointer",
                                          "fontSize": "12px",
                                          "color": "var(--text-primary)",
                                          "textAlign": "left",
                                          "whiteSpace": "nowrap"
                                        } as CSSProperties}>
                                          {lo?.name}
                                        </button>
                                      </Fragment>)}
                                    </AnchoredPopup>
                                  </>}
                                </div>
                              </div>
                              <textarea defaultValue={m?.editBody as React.ComponentProps<"textarea">["defaultValue"]} onChange={m?.bodyChange} placeholder={uiText("模块正文")} className={["hbs-configuration-88"].filter(Boolean).join(' ')} style={{
                                "width": "100%",
                                "minHeight": "120px",
                                "resize": "vertical",
                                "borderRadius": "8px",
                                "background": "var(--surface-2)",
                                "border": "1px solid var(--border-subtle)",
                                "outline": "none",
                                "padding": "9px 11px",
                                "fontSize": "12px",
                                "lineHeight": "1.7",
                                "color": "var(--text-primary)",
                                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                              } as CSSProperties} />
                              <div style={{
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": "flex-end",
                                "gap": "8px"
                              } as CSSProperties}>
                                <button type="button" onClick={m?.cancel} className={["hbs-configuration-89"].filter(Boolean).join(' ')} style={{
                                  "height": "28px",
                                  "padding": "0 12px",
                                  "borderRadius": "7px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "cursor": "pointer",
                                  "fontSize": "12px",
                                  "color": "var(--text-secondary)",
                                  "border": "1px solid var(--border-strong)"
                                } as CSSProperties}>
                                  {uiText("取消")}
                                </button>
                                <button type="button" onClick={m?.save} className={["hbs-configuration-90"].filter(Boolean).join(' ')} style={{
                                  "height": "28px",
                                  "padding": "0 14px",
                                  "borderRadius": "7px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "cursor": "pointer",
                                  "fontSize": "12px",
                                  "fontWeight": "500",
                                  "background": "var(--accent)",
                                  "color": "var(--accent-contrast)"
                                } as CSSProperties}>
                                  {uiText("保存")}
                                </button>
                              </div>
                            </div>
                          </>}
                        </div>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isStack) && <>
                    <div style={{
                      "background": "var(--surface-1)",
                      "border": "1px solid var(--border-subtle)",
                      "borderRadius": "10px",
                      "padding": "13px 16px 12px"
                    } as CSSProperties}>
                      <div style={{
                        "display": "flex",
                        "alignItems": "baseline",
                        "gap": "8px",
                        "paddingBottom": "12px"
                      } as CSSProperties}>
                        <span style={{
                          "flex": "1",
                          "minWidth": "0",
                          "fontSize": "11.5px",
                          "color": "var(--text-tertiary)"
                        } as CSSProperties}>
                          {uiText("按 PromptEnvelope 顺序装配")}
                        </span>
                        <span style={{
                          "flex": "none",
                          "fontSize": "11.5px",
                          "color": "var(--text-tertiary)"
                        } as CSSProperties}>
                          {uiText("合计")}
                        </span>
                        <span style={{
                          "flex": "none",
                          "fontSize": "12.5px",
                          "color": "var(--text-primary)",
                          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                        } as CSSProperties}>
                          {b?.stackTotal}
                        </span>
                      </div>
                      <div style={{
                        "display": "flex",
                        "flexDirection": "column",
                        "gap": "9px"
                      } as CSSProperties}>
                        {(b?.stack ?? []).map((sl, index52) => <Fragment key={index52}>
                          <div style={{
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "10px"
                          } as CSSProperties}>
                            <span style={{
                              "flex": "none",
                              "width": "52px",
                              "fontSize": "11.5px",
                              "color": "var(--text-tertiary)"
                            } as CSSProperties}>
                              {sl?.layer}
                            </span>
                            <div style={{
                              "flex": "1",
                              "minWidth": "0",
                              "height": "10px",
                              "borderRadius": "3px",
                              "background": "var(--surface-2)",
                              "overflow": "hidden"
                            } as CSSProperties}>
                              <div style={{
                                "height": "100%",
                                "borderRadius": "3px",
                                "width": sl?.pct,
                                "background": sl?.color,
                                "transition": "width 200ms ease"
                              } as CSSProperties} />
                            </div>
                            {Boolean(sl?.over) && <>
                              <span style={{
                                "flex": "none",
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "4px",
                                "fontSize": "11px",
                                "color": "var(--warning-text)",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                                  "flex": "none"
                                } as CSSProperties}>
                                  <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
                                  <path d="M12 9v4M12 17h.01" />
                                </svg>
                                <span>
                                  {uiText("单层超出建议")}
                                </span>
                              </span>
                            </>}
                            <span style={{
                              "flex": "none",
                              "minWidth": "46px",
                              "textAlign": "right",
                              "fontSize": "11.5px",
                              "color": "var(--text-secondary)",
                              "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                            } as CSSProperties}>
                              {sl?.tok}
                            </span>
                          </div>
                        </Fragment>)}
                      </div>
                      <div style={{
                        "display": "flex",
                        "alignItems": "center",
                        "justifyContent": "flex-end",
                        "paddingTop": "12px"
                      } as CSSProperties}>
                        <button type="button" onClick={b?.stackClick} className={["hbs-configuration-91"].filter(Boolean).join(' ')} style={{
                          "display": "inline-block",
                          "fontSize": "11.5px",
                          "color": "var(--accent)",
                          "cursor": "pointer",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {uiText("查看完整装配文本 ›")}
                        </button>
                      </div>
                    </div>
                  </>}
                  {Boolean(b?.isPermSum) && <>
                    <div style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "16px",
                      "flexWrap": "wrap",
                      "padding": "13px 4px 0",
                      "borderTop": "1px solid var(--border-subtle)"
                    } as CSSProperties}>
                      <span style={{
                        "fontSize": "11px",
                        "color": "var(--text-tertiary)"
                      } as CSSProperties}>
                        {uiText("权限档位")}
                      </span>
                      <span style={{
                        "fontSize": "13px",
                        "color": "var(--text-primary)"
                      } as CSSProperties}>
                        {b?.permTier}
                      </span>
                      <span style={{
                        "fontSize": "11.5px",
                        "color": "var(--text-faint)"
                      } as CSSProperties}>
                        {b?.permCapText}
                      </span>
                      <span style={{
                        "fontSize": "11.5px",
                        "color": "var(--text-secondary)"
                      } as CSSProperties}>
                        {b?.permApproval}
                      </span>
                      <div style={{
                        "flex": "1",
                        "minWidth": "12px"
                      } as CSSProperties} />
                      <button type="button" onClick={b?.permClick} className={["hbs-configuration-92"].filter(Boolean).join(' ')} style={{
                        "display": "inline-block",
                        "flex": "none",
                        "fontSize": "11.5px",
                        "color": "var(--accent)",
                        "cursor": "pointer",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {uiText("配置 ›")}
                      </button>
                    </div>
                  </>}
                  {Boolean(b?.isStats) && <>
                    <div className="hbs-overview-stats">
                      {(b?.stats ?? []).map((st, index53) => <Fragment key={index53}>
                        <div style={{
                          "display": "flex",
                          "flexDirection": "column",
                          "alignItems": "center",
                          "gap": "5px",
                          "padding": "10px 4px 12px",
                          "borderLeft": st?.sep
                        } as CSSProperties}>
                          <span style={{
                            "fontSize": "15px",
                            "color": "var(--text-primary)",
                            "fontVariantNumeric": "tabular-nums",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {st?.value}
                          </span>
                          <span style={{
                            "fontSize": "11px",
                            "color": "var(--text-tertiary)",
                            "textAlign": "center",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {st?.label}
                          </span>
                        </div>
                      </Fragment>)}
                    </div>
                  </>}
                  {Boolean(b?.isHeat) && <>
                    <div className="hbs-overview-calendar">
                      <div style={{
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "12px",
                        "padding": "0 2px 10px"
                      } as CSSProperties}>
                        <span style={{
                          "flex": "1",
                          "minWidth": "0",
                          "fontSize": "11px",
                          "fontWeight": "500",
                          "color": "var(--text-tertiary)"
                        } as CSSProperties}>
                          {b.heatTitle ?? uiText("Token 活动")}
                        </span>
                        <div style={{
                          "flex": "none",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "2px"
                        } as CSSProperties}>
                          {(b?.heatSegs ?? []).map((hs, index54) => <Fragment key={index54}>
                            <button type="button" onClick={hs?.click} aria-pressed={hs?.on} className={["hbs-configuration-93"].filter(Boolean).join(' ')} style={{
                              "height": "26px",
                              "padding": "0 10px",
                              "borderRadius": "7px",
                              "display": "flex",
                              "alignItems": "center",
                              "cursor": "pointer",
                              "fontSize": "12px",
                              "whiteSpace": "nowrap",
                              "fontWeight": hs?.weight,
                              "color": hs?.color,
                              "background": hs?.bg
                            } as CSSProperties}>
                              {hs?.name}
                            </button>
                          </Fragment>)}
                        </div>
                      </div>
                      <div className="hbs-overview-calendar__scroll" data-short={(b.heatColumnCount ?? 52) <= 35 || undefined}>
                        <div style={{
                          "position": "relative"
                        } as CSSProperties}>
                          <UsageHeatGrid heat={b.heat} heatColumnCount={b.heatColumnCount} />
                          <div style={{
                            "display": "grid",
                            "gridTemplateColumns": `repeat(${b?.heatColumnCount ?? 52},minmax(0,1fr))`,
                            "paddingTop": "7px"
                          } as CSSProperties}>
                            {(b?.months ?? []).map((mo, index56) => <Fragment key={index56}>
                              <span style={{
                                "fontSize": "11px",
                                "gridColumn": mo?.column ?? 'span 4',
                                "color": "var(--text-faint)"
                              } as CSSProperties}>
                                {mo?.name}
                              </span>
                            </Fragment>)}
                          </div>
                        </div>
                      </div>
                      {b.heatLegend}
                    </div>
                  </>}
                  {Boolean(b?.isDuo) && <div className="hbs-overview-duo">
                    <section>
                      <div className="hbs-overview-duo__heading"><span>{b.duoLeftTitle}</span><span>{b.duoLeftMeta}</span></div>
                      <div className="hbs-overview-duo__window" role="region" aria-label={String(b.duoLeftTitle ?? '')} tabIndex={0}>
                        {(b.duoRows ?? []).map((row, index) => <div key={index} className="hbs-overview-duo__row">
                          <span className="hbs-overview-duo__key">{row.k}</span>
                          <span className="hbs-overview-duo__value">{row.v}</span>
                        </div>)}
                      </div>
                    </section>
                    <section>
                      <div className="hbs-overview-duo__heading"><span>{b.duoRightTitle}</span><span>{b.duoRightMeta}</span></div>
                      <div className="hbs-overview-duo__window" role="region" aria-label={b.duoRightLabel ?? String(b.duoRightTitle ?? '')} tabIndex={0}>
                        {(b.duoBars ?? []).map((bar, index) => <button type="button" key={index} className="hbs-overview-duo__row hbs-overview-duo__bar-row" data-hbs-tooltip={bar.title} onClick={bar.click}>
                          <span className="hbs-overview-duo__name">{bar.name}</span>
                          <span className="hbs-overview-duo__track"><span style={{ width: bar.pct, background: bar.color }} /></span>
                          <span className="hbs-overview-duo__percent">{bar.pctText}</span>
                        </button>)}
                        {!b.duoBars?.length && <div className="hbs-overview-duo__empty">{b.duoEmptyText}</div>}
                      </div>
                    </section>
                  </div>}
                  {Boolean(b?.isPersona) && <>
                    <div style={{
                      "display": "flex",
                      "flexDirection": "column",
                      "gap": "16px",
                      "minWidth": "0"
                    } as CSSProperties}>
                      <div style={{
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "9px",
                        "flexWrap": "wrap",
                        "position": "relative"
                      } as CSSProperties}>
                        {Boolean(b?.psetRenaming) && <>
                          <input value={b?.psetName as React.ComponentProps<"input">["value"]} onChange={b?.psetNameChange} aria-label={uiText("预设名称")} style={{
                            "flex": "none",
                            "width": "180px",
                            "height": "28px",
                            "borderRadius": "7px",
                            "background": "var(--surface-2)",
                            "border": "1px solid var(--border-strong)",
                            "outline": "none",
                            "padding": "0 9px",
                            "fontSize": "13px",
                            "fontWeight": "600",
                            "color": "var(--text-primary)",
                            "fontFamily": "inherit"
                          } as CSSProperties} />
                          <button type="button" onClick={b?.psetRenameDone} className={["hbs-configuration-94"].filter(Boolean).join(' ')} style={{
                            "flex": "none",
                            "height": "26px",
                            "padding": "0 9px",
                            "borderRadius": "6px",
                            "display": "flex",
                            "alignItems": "center",
                            "cursor": "pointer",
                            "fontSize": "11.5px",
                            "color": "var(--accent)"
                          } as CSSProperties}>
                            {uiText("完成")}
                          </button>
                        </>}
                        {Boolean(b?.psetStatic) && <>
                          <button type="button" aria-label={uiText("切换人格预设")} aria-expanded={b?.psetOpen as React.AriaAttributes["aria-expanded"]} onClick={b?.psetToggle} className={["hbs-configuration-95"].filter(Boolean).join(' ')} style={{
                            "flex": "none",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "5px",
                            "height": "26px",
                            "padding": "0 7px",
                            "marginLeft": "-7px",
                            "borderRadius": "7px",
                            "cursor": "pointer"
                          } as CSSProperties}>
                            <span style={{
                              "fontSize": "13px",
                              "fontWeight": "600",
                              "color": "var(--text-primary)",
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              {b?.psetName}
                            </span>
                            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{
                              "flex": "none"
                            } as CSSProperties}>
                              <path d="m6 9 6 6 6-6" />
                            </svg>
                          </button>
                        </>}
                        <span style={{
                          "flex": "1",
                          "minWidth": "8px"
                        } as CSSProperties} />
                        {Boolean(b?.psetIsDefault) && <>
                          <span style={{
                            "flex": "none",
                            "fontSize": "11px",
                            "color": "var(--accent)",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {uiText("当前默认")}
                          </span>
                        </>}
                        {Boolean(b?.hasInh) && <>
                          <span style={{
                            "flex": "none",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "5px",
                            "fontSize": "11.5px",
                            "color": b?.inhColor,
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {Boolean(b?.inhOvr) && <>
                              <span style={{
                                "flex": "none",
                                "width": "4px",
                                "height": "4px",
                                "borderRadius": "50%",
                                "background": "var(--accent)"
                              } as CSSProperties} />
                            </>}
                            <span>
                              {b?.inhText}
                            </span>
                          </span>
                          <button type="button" onClick={b?.inhClick} className={["hbs-configuration-96"].filter(Boolean).join(' ')} style={{
                            "display": "inline-block",
                            "flex": "none",
                            "fontSize": "11.5px",
                            "color": "var(--accent)",
                            "cursor": "pointer",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {b?.inhAct}
                          </button>
                        </>}
                        {(b?.psetActs ?? []).map((pa, index59) => <Fragment key={index59}>
                          <button type="button" onClick={pa?.click} className={["hbs-configuration-97"].filter(Boolean).join(' ')} style={{
                            "flex": "none",
                            "height": "24px",
                            "padding": "0 7px",
                            "borderRadius": "6px",
                            "display": "flex",
                            "alignItems": "center",
                            "cursor": "pointer",
                            "fontSize": "11.5px",
                            "color": pa?.color,
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {pa?.label}
                          </button>
                        </Fragment>)}
                        {Boolean(b?.psetOpen) && <>
                          <AnchoredPopup onDismiss={b?.psetClose} style={{
                            "position": "absolute",
                            "left": "-7px",
                            "top": "32px",
                            "minWidth": "280px",
                            "background": "var(--surface-elevated)",
                            "borderRadius": "10px",
                            "border": "1px solid var(--border-subtle)",
                            "boxShadow": "var(--shadow-pop)",
                            "padding": "5px",
                            "zIndex": "95"
                          } as CSSProperties}>
                            {(b?.psetOptions ?? []).map((po, index60) => <Fragment key={index60}>
                              <button type="button" role="option" aria-selected={po?.on as React.AriaAttributes["aria-selected"]} onClick={po?.click} className={["hbs-configuration-98"].filter(Boolean).join(' ')} style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "9px",
                                "minHeight": "42px",
                                "padding": "5px 9px",
                                "borderRadius": "7px",
                                "cursor": "pointer",
                                "width": "100%"
                              } as CSSProperties}>
                                <span style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "display": "flex",
                                  "flexDirection": "column",
                                  "gap": "2px",
                                  "textAlign": "left"
                                } as CSSProperties}>
                                  <span style={{
                                    "fontSize": "12.5px",
                                    "color": "var(--text-primary)",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {po?.name}
                                  </span>
                                  <span style={{
                                    "fontSize": "10.5px",
                                    "color": "var(--text-faint)",
                                    "overflow": "hidden",
                                    "textOverflow": "ellipsis",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {po?.role}
                                  </span>
                                </span>
                                {Boolean(po?.on) && <>
                                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{
                                    "flex": "none"
                                  } as CSSProperties}>
                                    <path d="M20 6 9 17l-5-5" />
                                  </svg>
                                </>}
                              </button>
                            </Fragment>)}
                            <div style={{
                              "height": "1px",
                              "background": "var(--border-subtle)",
                              "margin": "5px 6px"
                            } as CSSProperties} />
                            {(b?.psetSources ?? []).map((pz, index61) => <Fragment key={index61}>
                              <button type="button" onClick={pz?.click} className={["hbs-configuration-99"].filter(Boolean).join(' ')} style={{
                                "width": "100%",
                                "display": "flex",
                                "alignItems": "center",
                                "height": "28px",
                                "padding": "0 9px",
                                "borderRadius": "7px",
                                "cursor": "pointer",
                                "fontSize": "12.5px",
                                "color": "var(--text-secondary)",
                                "textAlign": "left",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {pz?.label}
                              </button>
                            </Fragment>)}
                          </AnchoredPopup>
                        </>}
                      </div>
                      <div style={{
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "8px",
                        "flexWrap": "wrap",
                        "paddingBottom": "9px",
                        "borderBottom": "1px solid var(--border-subtle)"
                      } as CSSProperties}>
                        <div style={{
                          "flex": "1",
                          "minWidth": "0",
                          "display": "flex",
                          "alignItems": "center",
                          "gap": "7px",
                          "flexWrap": "wrap"
                        } as CSSProperties}>
                          {(b?.compile ?? []).map((cp, index62) => <Fragment key={index62}>
                            <span style={{
                              "flex": "none",
                              "display": "flex",
                              "alignItems": "center",
                              "gap": "7px",
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              <span style={{
                                "fontSize": "11.5px",
                                "color": cp?.c,
                                "fontVariantNumeric": "tabular-nums"
                              } as CSSProperties}>
                                {cp?.t}
                              </span>
                              {Boolean(cp?.sep) && <>
                                <span style={{
                                  "fontSize": "11.5px",
                                  "color": "var(--text-faint)"
                                } as CSSProperties}>
                                  {"·"}
                                </span>
                              </>}
                            </span>
                          </Fragment>)}
                        </div>
                        {Boolean(b?.refHas) && <>
                          <button type="button" onClick={b?.refClick} className={["hbs-configuration-100"].filter(Boolean).join(' ')} style={{
                            "display": "inline-block",
                            "flex": "none",
                            "fontSize": "11.5px",
                            "color": "var(--accent)",
                            "cursor": "pointer",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {b?.refLabel}
                          </button>
                        </>}
                        {Boolean(b?.refZero) && <>
                          <span style={{
                            "flex": "none",
                            "fontSize": "11.5px",
                            "color": "var(--text-faint)",
                            "whiteSpace": "nowrap"
                          } as CSSProperties}>
                            {b?.refZero}
                          </span>
                        </>}
                      </div>
                      {Boolean(b?.refOpen) && <>
                        <div style={{
                          "display": "flex",
                          "flexDirection": "column",
                          "gap": "1px",
                          "marginTop": "-6px"
                        } as CSSProperties}>
                          {(b?.refRows ?? []).map((rr, index63) => <Fragment key={index63}>
                            <div style={{
                              "display": "flex",
                              "alignItems": "center",
                              "gap": "10px",
                              "minHeight": "32px",
                              "padding": "4px 2px",
                              "borderBottom": "1px solid var(--border-subtle)"
                            } as CSSProperties}>
                              <span style={{
                                "flex": "1",
                                "minWidth": "0",
                                "fontSize": "11.5px",
                                "color": "var(--text-primary)",
                                "overflow": "hidden",
                                "textOverflow": "ellipsis",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {rr?.name}
                              </span>
                              <span style={{
                                "flex": "none",
                                "fontSize": "11px",
                                "color": "var(--text-faint)"
                              } as CSSProperties}>
                                {rr?.kind}
                              </span>
                            </div>
                          </Fragment>)}
                        </div>
                      </>}
                      <div style={{
                        "minWidth": "0",
                        "display": "flex",
                        "flexDirection": "column",
                        "gap": "18px"
                      } as CSSProperties}>
                        <div>
                          <div style={{
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "8px",
                            "flexWrap": "wrap",
                            "padding": "0 2px 5px"
                          } as CSSProperties}>
                            <span style={{
                              "flex": "1",
                              "minWidth": "120px",
                              "fontSize": "11px",
                              "fontWeight": "500",
                              "color": "var(--text-tertiary)"
                            } as CSSProperties}>
                              {uiText("引用链")}
                            </span>
                            {(b?.chainActs ?? []).map((ca, index64) => <Fragment key={index64}>
                              <button type="button" onClick={ca?.click} className={["hbs-configuration-101"].filter(Boolean).join(' ')} style={{
                                "flex": "none",
                                "height": "24px",
                                "padding": "0 8px",
                                "borderRadius": "6px",
                                "display": "flex",
                                "alignItems": "center",
                                "cursor": "pointer",
                                "fontSize": "11.5px",
                                "color": "var(--accent)",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {ca?.label}
                              </button>
                            </Fragment>)}
                          </div>
                          <div style={{
                            "fontSize": "11px",
                            "lineHeight": "1.6",
                            "color": "var(--text-faint)",
                            "padding": "0 2px 8px"
                          } as CSSProperties}>
                            {b?.chainNote}
                          </div>
                          {(b?.chain ?? []).map((cm, index65) => <Fragment key={index65}>
                            <div draggable={cm?.drag as React.ComponentProps<"div">["draggable"]} onDragStart={cm?.dragStart} onDragOver={cm?.dragOver} onDragEnd={cm?.dragEnd} onDrop={cm?.drop} className={["hbs-block"].filter(Boolean).join(' ')} style={{
                              "display": "flex",
                              "alignItems": "center",
                              "gap": "9px",
                              "minHeight": "46px",
                              "padding": "7px 4px",
                              "borderBottom": "1px solid var(--border-subtle)",
                              "borderTop": cm?.dropBd,
                              "opacity": cm?.opacity
                            } as CSSProperties}>
                              <span data-grip="1" title={uiText("拖动排序")} style={{
                                "flex": "none",
                                "width": "6px",
                                "height": "14px",
                                "cursor": "grab",
                                "display": "flex",
                                "alignItems": "center"
                              } as CSSProperties}>
                                <svg width="6" height="14" viewBox="0 0 6 14">
                                  <circle cx="1.2" cy="2" r="1.1" />
                                  <circle cx="4.8" cy="2" r="1.1" />
                                  <circle cx="1.2" cy="7" r="1.1" />
                                  <circle cx="4.8" cy="7" r="1.1" />
                                  <circle cx="1.2" cy="12" r="1.1" />
                                  <circle cx="4.8" cy="12" r="1.1" />
                                </svg>
                              </span>
                              <span style={{
                                "flex": "none",
                                "width": "14px",
                                "textAlign": "right",
                                "fontSize": "11px",
                                "color": "var(--text-faint)",
                                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                              } as CSSProperties}>
                                {cm?.no}
                              </span>
                              <div style={{
                                "flex": "1",
                                "minWidth": "0",
                                "display": "flex",
                                "flexDirection": "column",
                                "gap": "2px"
                              } as CSSProperties}>
                                <div style={{
                                  "display": "flex",
                                  "alignItems": "center",
                                  "gap": "6px",
                                  "flexWrap": "wrap"
                                } as CSSProperties}>
                                  <span style={{
                                    "fontSize": "12.5px",
                                    "color": cm?.nameColor
                                  } as CSSProperties}>
                                    {cm?.name}
                                  </span>
                                  {Boolean(cm?.kind) && <>
                                    <span style={{
                                      "height": "16px",
                                      "padding": "0 6px",
                                      "borderRadius": "5px",
                                      "fontSize": "10px",
                                      "lineHeight": "16px",
                                      "background": cm?.kindBg,
                                      "color": cm?.kindColor
                                    } as CSSProperties}>
                                      {cm?.kind}
                                    </span>
                                  </>}
                                  {Boolean(cm?.srcStatic) && <>
                                    <span style={{
                                      "height": "16px",
                                      "padding": "0 6px",
                                      "borderRadius": "5px",
                                      "fontSize": "10px",
                                      "lineHeight": "16px",
                                      "background": "var(--surface-2)",
                                      "color": "var(--text-tertiary)"
                                    } as CSSProperties}>
                                      {cm?.src}
                                    </span>
                                  </>}
                                  {Boolean(cm?.srcLink) && <>
                                    <button type="button" onClick={cm?.srcClick} data-hbs-tooltip={uiText("去这个插件的详情页")} className={["hbs-configuration-102"].filter(Boolean).join(' ')} style={{
                                      "height": "16px",
                                      "padding": "0 6px",
                                      "borderRadius": "5px",
                                      "fontSize": "10px",
                                      "lineHeight": "16px",
                                      "background": "var(--accent-soft)",
                                      "color": "var(--accent)",
                                      "whiteSpace": "nowrap",
                                      "cursor": "pointer"
                                    } as CSSProperties}>
                                      {(cm?.src ?? '') + " ›"}
                                    </button>
                                  </>}
                                </div>
                                {Boolean(cm?.hasWhy) && <>
                                  <span style={{
                                    "fontSize": "11px",
                                    "lineHeight": "1.5",
                                    "color": "var(--warning-text)"
                                  } as CSSProperties}>
                                    {cm?.why}
                                  </span>
                                </>}
                                {Boolean(cm?.slug) && <>
                                  <span style={{
                                    "fontSize": "11px",
                                    "color": "var(--text-faint)",
                                    "fontFamily": cm?.slugMono ? "'JetBrains Mono','Cascadia Code',Consolas,monospace" : undefined,
                                    "overflow": "hidden",
                                    "textOverflow": "ellipsis",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {cm?.slug}
                                  </span>
                                </>}
                              </div>
                              <span style={{
                                "flex": "none",
                                "fontSize": "11.5px",
                                "color": "var(--text-secondary)",
                                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                              } as CSSProperties}>
                                {cm?.tok}
                              </span>
                              <button type="button" onClick={cm?.edit} aria-label={uiText("编辑模块")} data-hbs-tooltip={uiText("编辑模块")} className={["hbs-configuration-103"].filter(Boolean).join(' ')} style={{
                                "flex": "none",
                                "width": "24px",
                                "height": "24px",
                                "borderRadius": "6px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": "center",
                                "cursor": "pointer",
                                "color": "var(--text-tertiary)"
                              } as CSSProperties}>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8l-1.3 4.4a.5.5 0 0 0 .6.6l4.4-1.3a2 2 0 0 0 .8-.5z" />
                                  <path d="m15 5 4 4" />
                                </svg>
                              </button>
                              <button type="button" role="switch" aria-checked={cm?.on as React.AriaAttributes["aria-checked"]} aria-label={uiText("启用模块")} onClick={cm?.toggle} style={{
                                "flex": "none",
                                "width": "32px",
                                "height": "18px",
                                "borderRadius": "9px",
                                "background": cm?.tBg,
                                "cursor": "pointer",
                                "padding": "2px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": cm?.tJust,
                                "transition": "background-color 160ms ease"
                              } as CSSProperties}>
                                <div style={{
                                  "width": "14px",
                                  "height": "14px",
                                  "borderRadius": "50%",
                                  "background": "var(--accent-contrast)",
                                  "boxShadow": "var(--shadow)"
                                } as CSSProperties} />
                              </button>
                              <button type="button" onClick={cm?.del} aria-label={t('prototype.ui.removeModuleReference')} data-hbs-tooltip={t('prototype.ui.removeModuleReference')} className={["hbs-configuration-104"].filter(Boolean).join(' ')} style={{
                                "flex": "none",
                                "width": "24px",
                                "height": "24px",
                                "borderRadius": "6px",
                                "display": "flex",
                                "alignItems": "center",
                                "justifyContent": "center",
                                "cursor": "pointer",
                                "color": "var(--text-tertiary)"
                              } as CSSProperties}>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M3 6h18" />
                                  <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
                                  <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                                </svg>
                              </button>
                            </div>
                          </Fragment>)}
                          <button type="button" onClick={b?.advToggle} aria-expanded={Boolean(b?.advOpen)} className={["hbs-configuration-105"].filter(Boolean).join(' ')} style={{
                            "display": "inline-flex",
                            "alignItems": "center",
                            "gap": "6px",
                            "height": "30px",
                            "padding": "0 2px",
                            "cursor": "pointer",
                            "fontSize": "12px",
                            "color": "var(--text-secondary)",
                            "width": "fit-content",
                            "maxWidth": "100%"
                          } as CSSProperties}>
                            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="hbs-theme-adv-chev" style={{
                              "flex": "none",
                              "color": "var(--text-tertiary)",
                              "transform": b?.advOpen ? "rotate(90deg)" : "rotate(0deg)"
                            } as CSSProperties}>
                              <path d="m9 18 6-6-6-6" />
                            </svg>
                            <span style={{ "whiteSpace": "nowrap" } as CSSProperties}>{b?.advLabel}</span>
                            {Boolean(b?.advSummary) && (
                              <span style={{
                                "fontSize": "11px",
                                "color": "var(--text-faint)",
                                "marginLeft": "2px",
                                "overflow": "hidden",
                                "textOverflow": "ellipsis",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {b?.advSummary}
                              </span>
                            )}
                          </button>
                          {Boolean(b?.advOpen) && <>
                            {b?.advPanel ? b.advPanel : (
                              <div style={{
                                "display": "flex",
                                "flexWrap": "wrap",
                                "gap": "6px",
                                "padding": "2px 2px 4px"
                              } as CSSProperties}>
                                {(b?.advActs ?? []).map((aa, index66) => <Fragment key={index66}>
                                  <button type="button" onClick={aa?.click} className={["hbs-configuration-106"].filter(Boolean).join(' ')} style={{
                                    "height": "26px",
                                    "padding": "0 10px",
                                    "borderRadius": "7px",
                                    "display": "flex",
                                    "alignItems": "center",
                                    "cursor": "pointer",
                                    "fontSize": "11.5px",
                                    "color": "var(--text-secondary)",
                                    "border": "1px solid var(--border-subtle)",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {aa?.label}
                                  </button>
                                </Fragment>)}
                              </div>
                            )}
                          </>}
                        </div>
                        <div>
                          <button type="button" onClick={b?.sampToggle} aria-expanded={Boolean(b?.sampOpen)} className={["hbs-configuration-107"].filter(Boolean).join(' ')} style={{
                            "display": "inline-flex",
                            "alignItems": "center",
                            "gap": "6px",
                            "height": "30px",
                            "padding": "0 2px",
                            "cursor": "pointer",
                            "fontSize": "12px",
                            "color": "var(--text-secondary)",
                            "width": "fit-content",
                            "maxWidth": "100%"
                          } as CSSProperties}>
                            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="hbs-theme-adv-chev" style={{
                              "flex": "none",
                              "color": "var(--text-tertiary)",
                              "transform": b?.sampOpen ? "rotate(90deg)" : "rotate(0deg)"
                            } as CSSProperties}>
                              <path d="m9 18 6-6-6-6" />
                            </svg>
                            <span style={{ "whiteSpace": "nowrap" } as CSSProperties}>{b?.sampLabel}</span>
                            {Boolean(b?.sampSummary) && (
                              <span style={{
                                "fontSize": "11px",
                                "color": b?.sampSummaryActive ? "var(--accent)" : "var(--text-faint)",
                                "marginLeft": "2px",
                                "overflow": "hidden",
                                "textOverflow": "ellipsis",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {b?.sampSummary}
                              </span>
                            )}
                          </button>
                          {Boolean(b?.sampOpen) && <>
                            {b?.sampPanel ? b.sampPanel : (
                            <div>
                              {(b?.samp ?? []).map((sp, index67) => <Fragment key={index67}>
                                <div style={{
                                  "display": "flex",
                                  "alignItems": "center",
                                  "gap": "11px",
                                  "minHeight": "38px",
                                  "padding": "5px 2px",
                                  "borderBottom": "1px solid var(--border-subtle)"
                                } as CSSProperties}>
                                  <span style={{
                                    "flex": "none",
                                    "width": "134px",
                                    "fontSize": "11.5px",
                                    "color": sp?.nameColor,
                                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                                    "overflow": "hidden",
                                    "textOverflow": "ellipsis",
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {sp?.k}
                                  </span>
                                  {Boolean(sp?.ok) && <>
                                    <span style={{
                                      "flex": "none",
                                      "height": "18px",
                                      "padding": "0 6px",
                                      "borderRadius": "5px",
                                      "fontSize": "10.5px",
                                      "lineHeight": "18px",
                                      "background": sp?.tagBg,
                                      "color": sp?.tagColor,
                                      "whiteSpace": "nowrap"
                                    } as CSSProperties}>
                                      {sp?.tag}
                                    </span>
                                    <button type="button" aria-label={sp?.k as React.AriaAttributes["aria-label"]} aria-disabled={sp?.aria as React.AriaAttributes["aria-disabled"]} tabIndex={sp?.tabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={sp?.why as React.ComponentProps<"button">["title"]} aria-description={sp?.why as React.ComponentProps<"button">["title"]} onClick={sp?.slide} style={{
                                      "position": "relative",
                                      "flex": "1",
                                      "minWidth": "72px",
                                      "maxWidth": "190px",
                                      "height": "14px",
                                      "display": "flex",
                                      "alignItems": "center",
                                      "cursor": sp?.cursor,
                                      "opacity": sp?.dim
                                    } as CSSProperties}>
                                      <div style={{
                                        "width": "100%",
                                        "height": "3px",
                                        "borderRadius": "2px",
                                        "background": "var(--surface-2)"
                                      } as CSSProperties} />
                                      <div style={{
                                        "position": "absolute",
                                        "left": "0",
                                        "top": "5.5px",
                                        "height": "3px",
                                        "borderRadius": "2px",
                                        "background": sp?.fill,
                                        "width": sp?.pct
                                      } as CSSProperties} />
                                      <div style={{
                                        "position": "absolute",
                                        "top": "0",
                                        "left": sp?.pct,
                                        "width": "14px",
                                        "height": "14px",
                                        "borderRadius": "50%",
                                        "marginLeft": "-7px",
                                        "background": "var(--accent-contrast)",
                                        "border": "1px solid var(--border-subtle)",
                                        "boxShadow": "var(--shadow)"
                                      } as CSSProperties} />
                                    </button>
                                    <span style={{
                                      "flex": "none",
                                      "width": "42px",
                                      "textAlign": "right",
                                      "fontSize": "11.5px",
                                      "color": sp?.valColor,
                                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                                      "fontVariantNumeric": "tabular-nums"
                                    } as CSSProperties}>
                                      {sp?.val}
                                    </span>
                                    <button type="button" aria-disabled={sp?.aria as React.AriaAttributes["aria-disabled"]} tabIndex={sp?.tabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={sp?.why as React.ComponentProps<"button">["title"]} aria-description={sp?.why as React.ComponentProps<"button">["title"]} onClick={sp?.togg} className={["hbs-configuration-108"].filter(Boolean).join(' ')} style={{
                                      "display": "inline-block",
                                      "flex": "none",
                                      "fontSize": "11.5px",
                                      "color": sp?.actColor,
                                      "cursor": sp?.cursor,
                                      "whiteSpace": "nowrap"
                                    } as CSSProperties}>
                                      {sp?.act}
                                    </button>
                                  </>}
                                  {Boolean(sp?.no) && <>
                                    <span style={{
                                      "flex": "1",
                                      "minWidth": "0",
                                      "fontSize": "11.5px",
                                      "color": "var(--text-faint)"
                                    } as CSSProperties}>
                                      {sp?.noText}
                                    </span>
                                  </>}
                                </div>
                              </Fragment>)}
                                <div style={{
                                  "fontSize": "11px",
                                  "lineHeight": "1.6",
                                  "color": "var(--text-faint)",
                                  "padding": "8px 2px 0",
                                  "textWrap": "pretty"
                                } as CSSProperties}>
                                  {b?.sampNote}
                                </div>
                              </div>
                            )}
                          </>}
                        </div>
                      </div>
                    </div>
                  </>}
                  {Boolean(b?.isExec) && <>
                    <div style={{
                      "display": "grid",
                      "gridTemplateColumns": b?.cols,
                      "gap": "16px",
                      "alignItems": "start"
                    } as CSSProperties}>
                      <div style={{
                        "minWidth": "0",
                        "display": "flex",
                        "flexDirection": "column",
                        "gap": "20px"
                      } as CSSProperties}>
                        {(b?.sections ?? []).map((sec, index68) => <Fragment key={index68}>
                          <div>
                            <div style={{
                              "display": "flex",
                              "alignItems": "baseline",
                              "gap": "8px",
                              "padding": "0 2px 3px"
                            } as CSSProperties}>
                              <span style={{
                                "flex": "none",
                                "fontSize": "12px",
                                "fontWeight": "500",
                                "color": "var(--text-primary)"
                              } as CSSProperties}>
                                {sec?.title}
                              </span>
                              {Boolean(sec?.hasNote) && <>
                                <span style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "fontSize": "11px",
                                  "lineHeight": "1.5",
                                  "color": "var(--text-faint)",
                                  "textWrap": "pretty"
                                } as CSSProperties}>
                                  {sec?.note}
                                </span>
                              </>}
                              {Boolean(sec?.noNote) && <>
                                <span style={{
                                  "flex": "1",
                                  "minWidth": "0"
                                } as CSSProperties} />
                              </>}
                              {Boolean(sec?.hasAct) && <>
                                <button type="button" onClick={sec?.actClick} className={["hbs-configuration-109"].filter(Boolean).join(' ')} style={{
                                  "flex": "none",
                                  "height": "26px",
                                  "padding": "0 10px",
                                  "borderRadius": "7px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "cursor": "pointer",
                                  "fontSize": "11.5px",
                                  "color": "var(--text-secondary)",
                                  "border": "1px solid var(--border-strong)",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {sec?.act}
                                </button>
                              </>}
                            </div>
                            <div style={{
                              "fontSize": "11.5px",
                              "lineHeight": "1.65",
                              "color": "var(--text-tertiary)",
                              "padding": "0 2px 7px",
                              "textWrap": "pretty"
                            } as CSSProperties}>
                              {sec?.sub}
                            </div>
                            {(sec?.rows ?? []).map((er, index69) => <Fragment key={index69}>
                              <button type="button" role="radio" aria-checked={er?.on as React.AriaAttributes["aria-checked"]} aria-description={er?.tooltip} data-hbs-tooltip={er?.tooltip} onClick={er?.click} className={["hbs-configuration-110"].filter(Boolean).join(' ')} style={{
                                "width": "100%",
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "10px",
                                "minHeight": "42px",
                                "padding": "6px 8px",
                                "borderRadius": "8px",
                                "cursor": "pointer",
                                "textAlign": "left",
                                "background": er?.bg,
                                "opacity": er?.dim
                              } as CSSProperties}>
                                <span style={{
                                  "flex": "none",
                                  "width": "22px",
                                  "height": "22px",
                                  "borderRadius": "6px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "justifyContent": "center",
                                  "fontSize": "10.5px",
                                  "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                                  "background": er?.mbg,
                                  "color": er?.mfg
                                } as CSSProperties}>
                                  {Boolean(er?.noIco) && <>
                                    {er?.mark}
                                  </>}
                                  {Boolean(er?.hasIco) && <>
                                    <div className="sc-host" data-sc-name="鸿宝书 文件图标">
                                      {slots.FileIcon?.({
                                        "kind": "provider",
                                        "pid": er?.pid,
                                        "mark": er?.mark,
                                        "size": "13",
                                        "color": er?.mfg
                                      })}
                                    </div>
                                  </>}
                                </span>
                                <span style={{
                                  "flex": "none",
                                  "fontSize": "12.5px",
                                  "color": "var(--text-primary)",
                                  "fontFamily": er?.font,
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {er?.name}
                                </span>
                                <span style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "fontSize": "11.5px",
                                  "color": "var(--text-tertiary)",
                                  "fontFamily": er?.font,
                                  "overflow": "hidden",
                                  "textOverflow": "ellipsis",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {er?.meta}
                                </span>
                                {(er?.tags ?? []).map((tg, index70) => <Fragment key={index70}>
                                  <span style={{
                                    "flex": "none",
                                    "height": "18px",
                                    "padding": "0 7px",
                                    "borderRadius": "5px",
                                    "fontSize": "10.5px",
                                    "lineHeight": "18px",
                                    "background": "var(--surface-2)",
                                    "color": tg?.c,
                                    "whiteSpace": "nowrap"
                                  } as CSSProperties}>
                                    {tg?.t}
                                  </span>
                                </Fragment>)}
                              </button>
                            </Fragment>)}
                            {Boolean(sec?.isEmpty) && <>
                              <div style={{
                                "fontSize": "11.5px",
                                "color": "var(--text-faint)",
                                "padding": "8px 2px"
                              } as CSSProperties}>
                                {sec?.empty}
                              </div>
                            </>}
                          </div>
                        </Fragment>)}
                      </div>
                    </div>
                  </>}
                  {Boolean(b?.isCaption) && <>
                    <div style={{
                      "fontSize": "11px",
                      "color": "var(--text-faint)",
                      "padding": "0 2px",
                      "lineHeight": "1.6"
                    } as CSSProperties}>
                      {b?.caption}
                    </div>
                  </>}
                </div>
              </Fragment>)}
            </div>
          </>}
        </div>
      </>}
      {Boolean(values.v?.asmOpen) && <>
        <div aria-hidden="true" onClick={values.v?.asmClose} style={{
          "position": "fixed",
          "inset": "0",
          "zIndex": "126",
          "background": "rgba(0,0,0,0.30)"
        } as CSSProperties} />
        <div ref={asmModal.rootRef} onKeyDownCapture={asmModal.onKeyDownCapture} onKeyDown={asmModal.onKeyDown} tabIndex={-1} aria-modal="true" data-hbs-modal="asm" data-screen-label="完整装配文本" role="dialog" aria-label={uiText("完整装配文本")} style={{
          "position": "fixed",
          "left": "50%",
          "top": "50%",
          "transform": "translate(-50%,-50%)",
          "width": "min(760px,90vw)",
          "maxHeight": "84vh",
          "display": "flex",
          "flexDirection": "column",
          "background": "var(--surface-elevated)",
          "borderRadius": "16px",
          "border": "1px solid var(--border-subtle)",
          "boxShadow": "var(--shadow-pop)",
          "zIndex": "127",
          "overflow": "hidden"
        } as CSSProperties}>
          <div style={{
            "flex": "none",
            "display": "flex",
            "alignItems": "center",
            "gap": "10px",
            "padding": "16px 18px 13px",
            "borderBottom": "1px solid var(--border-subtle)"
          } as CSSProperties}>
            <span style={{
              "flex": "none",
              "fontSize": "13px",
              "fontWeight": "600",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {uiText("完整装配文本")}
            </span>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "fontSize": "11.5px",
              "color": "var(--text-tertiary)",
              "whiteSpace": "nowrap",
              "overflow": "hidden",
              "textOverflow": "ellipsis"
            } as CSSProperties}>
              {(values.v?.asmCount ?? '') + uiText(" · 合计 ") + (values.v?.asmTotalText ?? '')}
            </span>
            <button type="button" data-copied={values.v?.asmCopied ? "" : undefined} onClick={values.v?.asmCopy} className={["hbs-configuration-111"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "height": "26px",
              "padding": "0 11px",
              "borderRadius": "7px",
              "display": "flex",
              "alignItems": "center",
              "gap": "6px",
              "cursor": "pointer",
              "whiteSpace": "nowrap",
              "fontSize": "12px",
              "color": "var(--text-secondary)",
              "border": "1px solid var(--border-strong)"
            } as CSSProperties}>
              {values.v?.asmCopied ? <Check size={12} aria-hidden="true" /> : <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="9" width="12" height="12" rx="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>}
              <span style={{
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {uiText(values.v?.asmCopied ? "已复制" : "复制全文")}
              </span>
            </button>
            <button ref={asmModal.closeRef} type="button" aria-label={uiText("关闭")} data-hbs-tooltip={uiText("关闭")} onClick={values.v?.asmClose} className={["hbs-configuration-112"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "26px",
              "height": "26px",
              "borderRadius": "7px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          <div style={{
            "flex": "1",
            "minHeight": "0",
            "overflowY": "auto",
            "overflowX": "hidden",
            "padding": "0 18px 18px"
          } as CSSProperties}>
            {(values.v?.asmSections ?? []).map((sec, index71) => <Fragment key={index71}>
              <div>
                <button type="button" onClick={sec?.toggle} className={["hbs-configuration-113"].filter(Boolean).join(' ')} style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "7px",
                  "width": "100%",
                  "height": "32px",
                  "borderBottom": "1px solid var(--border-subtle)",
                  "cursor": "pointer"
                } as CSSProperties}>
                  <svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-faint)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="hbs-theme-adv-chev" style={{
                    "flex": "none",
                    "transform": "rotate(" + (sec?.rot ?? '') + ")"
                  } as CSSProperties}>
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "textAlign": "left",
                    "fontSize": "11px",
                    "color": "var(--text-tertiary)",
                    "whiteSpace": "nowrap",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis"
                  } as CSSProperties}>
                    {sec?.label}
                  </span>
                </button>
                {Boolean(sec?.open) && <>
                  <div style={{
                    "margin": "10px 0 14px",
                    "borderRadius": "8px",
                    "background": "var(--code-bg)",
                    "padding": "11px 13px",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "fontSize": "12px",
                    "lineHeight": "1.75",
                    "color": "var(--text-secondary)",
                    "whiteSpace": "pre-wrap",
                    "overflowWrap": "anywhere"
                  } as CSSProperties}>
                    {sec?.body}
                  </div>
                </>}
              </div>
            </Fragment>)}
          </div>
        </div>
      </>}
      {Boolean(values.v?.libOpen) && <>
        <div aria-hidden="true" onClick={values.v?.libClose} style={{
          "position": "fixed",
          "inset": "0",
          "zIndex": "122",
          "background": "rgba(0,0,0,0.30)"
        } as CSSProperties} />
        <div ref={libModal.rootRef} onKeyDownCapture={libModal.onKeyDownCapture} onKeyDown={libModal.onKeyDown} tabIndex={-1} aria-modal="true" data-hbs-modal="lib" data-screen-label="Prompt Module 资产池" role="dialog" aria-label={uiText("Prompt Module 资产池")} style={{
          "position": "fixed",
          "left": "50%",
          "top": "50%",
          "transform": "translate(-50%,-50%)",
          "width": "min(1100px,92vw)",
          "maxHeight": "86vh",
          "display": "flex",
          "flexDirection": "column",
          "background": "var(--surface-elevated)",
          "borderRadius": "16px",
          "border": "1px solid var(--border-subtle)",
          "boxShadow": "var(--shadow-pop)",
          "zIndex": "123",
          "overflow": "hidden"
        } as CSSProperties}>
          <div style={{
            "flex": "none",
            "display": "flex",
            "alignItems": "center",
            "gap": "10px",
            "padding": "15px 18px 6px"
          } as CSSProperties}>
            <span style={{
              "flex": "none",
              "fontSize": "13px",
              "fontWeight": "600",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {uiText("Prompt Module 资产池")}
            </span>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "fontSize": "11.5px",
              "color": "var(--text-tertiary)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.v?.libCount}
            </span>
            <button type="button" onClick={values.v?.libNew} className={["hbs-configuration-114"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "height": "26px",
              "padding": "0 11px",
              "borderRadius": "7px",
              "display": "flex",
              "alignItems": "center",
              "cursor": "pointer",
              "fontSize": "12px",
              "fontWeight": "500",
              "background": "var(--accent)",
              "color": "var(--accent-contrast)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {uiText("＋ 新建模块")}
            </button>
            <button ref={libModal.closeRef} type="button" aria-label={uiText("关闭")} data-hbs-tooltip={uiText("关闭")} onClick={values.v?.libClose} className={["hbs-configuration-115"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "26px",
              "height": "26px",
              "borderRadius": "7px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          <div style={{
            "flex": "none",
            "fontSize": "11.5px",
            "color": "var(--text-faint)",
            "padding": "0 18px 12px"
          } as CSSProperties}>
            {values.v?.libNote}
          </div>
          <div style={{
            "flex": "1",
            "minHeight": "0",
            "display": "grid",
            "gridTemplateColumns": "200px minmax(0,1fr)",
            "gap": "18px",
            "padding": "0 18px 18px",
            "overflow": "hidden"
          } as CSSProperties}>
            <div style={{
              "minWidth": "0",
              "overflowY": "auto",
              "overflowX": "hidden",
              "display": "flex",
              "flexDirection": "column",
              "gap": "14px"
            } as CSSProperties}>
              <SearchField type="text" shellClassName="hbs-config-search hbs-config-library-search" value={String(values.v?.libQ ?? "")} onValueChange={value => values.v?.libInput?.(value)} placeholder={uiText("搜索名称、ID、来源包…")} aria-label={uiText("搜索模块")} />
              {(values.v?.libFilters ?? []).map((lf, index72) => <Fragment key={index72}>
                <div>
                  <div style={{
                    "fontSize": "11px",
                    "fontWeight": "500",
                    "color": "var(--text-tertiary)",
                    "padding": "0 2px 4px"
                  } as CSSProperties}>
                    {lf?.label}
                  </div>
                  <div role="radiogroup" aria-label={lf?.label as React.AriaAttributes["aria-label"]} style={{
                    "display": "flex",
                    "flexWrap": "wrap",
                    "gap": "3px"
                  } as CSSProperties}>
                    {(lf?.opts ?? []).map((lo, index73) => <Fragment key={index73}>
                      <button type="button" role="radio" aria-checked={lo?.on as React.AriaAttributes["aria-checked"]} onClick={lo?.click} className={["hbs-configuration-117"].filter(Boolean).join(' ')} style={{
                        "height": "23px",
                        "padding": "0 8px",
                        "borderRadius": "6px",
                        "display": "flex",
                        "alignItems": "center",
                        "cursor": "pointer",
                        "fontSize": "11px",
                        "color": lo?.color,
                        "background": lo?.bg,
                        "maxWidth": "100%",
                        "overflow": "hidden",
                        "textOverflow": "ellipsis",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {lo?.name}
                      </button>
                    </Fragment>)}
                  </div>
                </div>
              </Fragment>)}
            </div>
            <div style={{
              "minWidth": "0",
              "overflowY": "auto",
              "overflowX": "hidden"
            } as CSSProperties}>
              {(values.v?.libRows ?? []).map((lr, index74) => <Fragment key={index74}>
                <div className={["hbs-block"].filter(Boolean).join(' ')} style={{
                  "padding": "11px 4px",
                  "borderBottom": "1px solid var(--border-subtle)",
                  "opacity": lr?.dim
                } as CSSProperties}>
                  <div style={{
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "7px",
                    "flexWrap": "wrap"
                  } as CSSProperties}>
                    <span style={{
                      "fontSize": "12.5px",
                      "color": "var(--text-primary)"
                    } as CSSProperties}>
                      {lr?.name}
                    </span>
                    {Boolean(lr?.kind) && <>
                      <span style={{
                        "height": "16px",
                        "padding": "0 6px",
                        "borderRadius": "5px",
                        "fontSize": "10px",
                        "lineHeight": "16px",
                        "background": "var(--surface-2)",
                        "color": "var(--text-secondary)"
                      } as CSSProperties}>
                        {lr?.kind}
                      </span>
                    </>}
                    {Boolean(lr?.official) && <>
                      <span style={{
                        "height": "16px",
                        "padding": "0 6px",
                        "borderRadius": "5px",
                        "fontSize": "10px",
                        "lineHeight": "16px",
                        "background": "var(--accent-soft)",
                        "color": "var(--accent)"
                      } as CSSProperties}>
                        {uiText("官方")}
                      </span>
                    </>}
                    <div style={{
                      "flex": "1",
                      "minWidth": "12px"
                    } as CSSProperties} />
                    <div data-reveal="row" style={{
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "4px",
                      "opacity": "0.75",
                      "transition": "opacity 140ms ease"
                    } as CSSProperties}>
                      <button type="button" aria-disabled={lr?.addAria as React.AriaAttributes["aria-disabled"]} tabIndex={lr?.addTabi as React.ComponentProps<"button">["tabIndex"]} onClick={lr?.addClick} style={{
                        "height": "24px",
                        "padding": "0 9px",
                        "borderRadius": "6px",
                        "display": "flex",
                        "alignItems": "center",
                        "cursor": "pointer",
                        "fontSize": "11px",
                        "color": lr?.addColor,
                        "border": "1px solid " + (lr?.addBd ?? ''),
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {lr?.addLabel}
                      </button>
                      <button type="button" onClick={lr?.editClick} className={["hbs-configuration-118"].filter(Boolean).join(' ')} style={{
                        "height": "24px",
                        "padding": "0 9px",
                        "borderRadius": "6px",
                        "display": "flex",
                        "alignItems": "center",
                        "cursor": "pointer",
                        "fontSize": "11px",
                        "color": "var(--text-secondary)",
                        "border": "1px solid var(--border-strong)",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {uiText("编辑")}
                      </button>
                      <button type="button" onClick={lr?.unlinkClick} className={["hbs-configuration-119"].filter(Boolean).join(' ')} style={{
                        "height": "24px",
                        "padding": "0 9px",
                        "borderRadius": "6px",
                        "display": "flex",
                        "alignItems": "center",
                        "cursor": "pointer",
                        "fontSize": "11px",
                        "color": "var(--text-secondary)",
                        "border": "1px solid var(--border-strong)",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {uiText("解除来源")}
                      </button>
                      <button type="button" aria-disabled={lr?.delAria as React.AriaAttributes["aria-disabled"]} tabIndex={lr?.delTabi as React.ComponentProps<"button">["tabIndex"]} data-hbs-tooltip={lr?.delWhy as React.ComponentProps<"button">["title"]} aria-description={lr?.delWhy as React.ComponentProps<"button">["title"]} onClick={lr?.delClick} style={{
                        "height": "24px",
                        "padding": "0 9px",
                        "borderRadius": "6px",
                        "display": "flex",
                        "alignItems": "center",
                        "cursor": "pointer",
                        "fontSize": "11px",
                        "color": lr?.delColor,
                        "border": "1px solid " + (lr?.delBd ?? ''),
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {uiText("删除")}
                      </button>
                    </div>
                  </div>
                  <div style={{
                    "fontSize": "11.5px",
                    "lineHeight": "1.6",
                    "color": lr?.descColor,
                    "padding": "4px 0 3px",
                    "textWrap": "pretty"
                  } as CSSProperties}>
                    {lr?.desc}
                  </div>
                  <div style={{
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "12px",
                    "flexWrap": "wrap",
                    "fontSize": "11px",
                    "color": "var(--text-faint)",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                  } as CSSProperties}>
                    <span>
                      {lr?.slug}
                    </span>
                    <span>
                      {lr?.ver}
                    </span>
                    <span>
                      {lr?.tok}
                    </span>
                    <span>
                      {lr?.refs}
                    </span>
                    {Boolean(lr?.pkgStatic) && <>
                      <span>
                        {lr?.pkg}
                      </span>
                    </>}
                    {Boolean(lr?.pkgLink) && <>
                      <button type="button" onClick={lr?.pkgClick} data-hbs-tooltip={uiText("去这个插件的详情页")} className={["hbs-configuration-120"].filter(Boolean).join(' ')} style={{
                        "display": "inline-block",
                        "fontSize": "11px",
                        "color": "var(--accent)",
                        "cursor": "pointer",
                        "fontFamily": "inherit"
                      } as CSSProperties}>
                        {(lr?.pkg ?? '') + " ›"}
                      </button>
                    </>}
                  </div>
                </div>
              </Fragment>)}
              {Boolean(values.v?.libEmptyOn) && <>
                <div style={{
                  "fontSize": "12px",
                  "color": "var(--text-faint)",
                  "padding": "20px 4px"
                } as CSSProperties}>
                  {uiText("没有符合筛选条件的模块")}
                </div>
              </>}
            </div>
          </div>
        </div>
      </>}
      {Boolean(values.v?.subOpen) && <>
        <div aria-hidden="true" onClick={values.v?.subClose} style={{
          "position": "fixed",
          "inset": "0",
          "zIndex": "126",
          "background": "rgba(0,0,0,0.30)"
        } as CSSProperties} />
        <div ref={subModal.rootRef} onKeyDownCapture={subModal.onKeyDownCapture} onKeyDown={subModal.onKeyDown} tabIndex={-1} aria-modal="true" data-hbs-modal="sub" data-screen-label="订阅登录" role="dialog" aria-label={uiText("订阅登录")} style={{
          "position": "fixed",
          "left": "50%",
          "top": "50%",
          "transform": "translate(-50%,-50%)",
          "width": "min(520px,92vw)",
          "background": "var(--surface-elevated)",
          "borderRadius": "14px",
          "border": "1px solid var(--border-subtle)",
          "boxShadow": "var(--shadow-pop)",
          "zIndex": "127",
          "padding": "16px",
          "display": "flex",
          "flexDirection": "column",
          "gap": "12px"
        } as CSSProperties}>
          <div style={{
            "display": "flex",
            "alignItems": "center",
            "gap": "10px"
          } as CSSProperties}>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "fontSize": "13px",
              "fontWeight": "600",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {values.v?.subTitle ?? uiText("登录订阅")}
            </span>
            <button ref={subModal.closeRef} type="button" aria-label={uiText("关闭")} data-hbs-tooltip={uiText("关闭")} onClick={values.v?.subClose} className={["hbs-configuration-125"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "24px",
              "height": "24px",
              "borderRadius": "6px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          {Boolean(values.v?.subIsPick) && <>
            <div style={{
              "display": "flex",
              "flexDirection": "column",
              "gap": "5px"
            } as CSSProperties}>
              {(values.v?.subProvs ?? []).map((sp, index77) => <Fragment key={index77}>
                <button type="button" role="radio" aria-checked={sp?.on as React.AriaAttributes["aria-checked"]} onClick={sp?.click} className={["hbs-configuration-126"].filter(Boolean).join(' ')} style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "10px",
                  "padding": "9px 11px",
                  "borderRadius": "10px",
                  "cursor": "pointer",
                  "textAlign": "left",
                  "background": sp?.bg,
                  "border": "1px solid " + (sp?.bd ?? '')
                } as CSSProperties}>
                  <span style={{
                    "flex": "none",
                    "width": "22px",
                    "height": "22px",
                    "borderRadius": "7px",
                    "display": "flex",
                    "alignItems": "center",
                    "justifyContent": "center",
                    "fontSize": "11px",
                    "fontWeight": "600",
                    "background": sp?.mbg,
                    "color": sp?.mfg
                  } as CSSProperties}>
                    {Boolean(sp?.noIco) && <>
                      {sp?.mark}
                    </>}
                    {Boolean(sp?.hasIco) && <>
                      <div className="sc-host" data-sc-name="鸿宝书 文件图标">
                        {slots.FileIcon?.({
                          "kind": "provider",
                          "pid": sp?.pid,
                          "mark": sp?.mark,
                          "size": "13",
                          "color": sp?.mfg
                        })}
                      </div>
                    </>}
                  </span>
                  <span style={{
                    "flex": "none",
                    "fontSize": "12.5px",
                    "fontWeight": "500",
                    "color": "var(--text-primary)"
                  } as CSSProperties}>
                    {sp?.name}
                  </span>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap",
                    "fontSize": "11.5px",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    {sp?.meta}
                  </span>
                  <span style={{
                    "flex": "none",
                    "fontSize": "11px",
                    "color": sp?.stateColor
                  } as CSSProperties}>
                    {sp?.state}
                  </span>
                </button>
              </Fragment>)}
            </div>
            <div style={{
              "fontSize": "11.5px",
              "lineHeight": "1.7",
              "color": "var(--text-tertiary)",
              "textWrap": "pretty"
            } as CSSProperties}>
              {values.v?.subNote}
            </div>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "flex-end",
              "gap": "9px"
            } as CSSProperties}>
              {Boolean(values.v?.subManageAvailable) ? <button type="button" onClick={values.v?.subManage} className={["hbs-configuration-127"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "28px",
                "padding": "0 13px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "12px",
                "color": "var(--text-secondary)",
                "border": "1px solid var(--border-strong)"
              } as CSSProperties}>
                {uiText("管理")}
              </button> : <button type="button" onClick={values.v?.subClose} className={["hbs-configuration-127"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "28px",
                "padding": "0 13px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "12px",
                "color": "var(--text-secondary)",
                "border": "1px solid var(--border-strong)"
              } as CSSProperties}>
                {uiText("取消")}
              </button>}
              <button type="button" onClick={values.v?.subStart} className={["hbs-configuration-128"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "28px",
                "padding": "0 13px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "gap": "7px",
                "cursor": "pointer",
                "fontSize": "12px",
                "fontWeight": "500",
                "background": "var(--accent)",
                "color": "var(--accent-contrast)"
              } as CSSProperties}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M15 3h6v6" />
                  <path d="M10 14 21 3" />
                  <path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" />
                </svg>
                <span>
                  {uiText("在浏览器中授权")}
                </span>
              </button>
            </div>
          </>}
          {Boolean(values.v?.subIsManage) && <>
            <div style={{
              "display": "flex",
              "flexDirection": "column",
              "gap": "6px",
              "padding": "2px 0 4px"
            } as CSSProperties}>
              {(values.v?.subAccountRows ?? []).map((ar, index78) => <Fragment key={index78}>
                <div style={{
                  "display": "flex",
                  "alignItems": "baseline",
                  "gap": "12px",
                  "minHeight": "24px"
                } as CSSProperties}>
                  <span style={{
                    "flex": "none",
                    "width": "64px",
                    "fontSize": "12px",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    {ar?.k}
                  </span>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "12.5px",
                    "color": "var(--text-primary)",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {ar?.v}
                  </span>
                </div>
              </Fragment>)}
            </div>
            <div style={{
              "fontSize": "11px",
              "fontWeight": "500",
              "color": "var(--text-tertiary)",
              "padding": "6px 2px 4px"
            } as CSSProperties}>
              {uiText("可用模型")}
            </div>
            {Boolean(values.v?.subModelsEmpty) && <>
              <div style={{
                "fontSize": "11.5px",
                "color": "var(--text-faint)",
                "padding": "7px 2px"
              } as CSSProperties}>
                {uiText("还没有拿到这个订阅的模型目录；刷新渠道模型后再来。")}
              </div>
            </>}
            {!values.v?.subModelsEmpty && <>
              {values.v?.subModelSelector}
            </>}
            <div style={{
              "fontSize": "11.5px",
              "lineHeight": "1.65",
              "color": "var(--text-tertiary)",
              "padding": "6px 2px 0",
              "textWrap": "pretty"
            } as CSSProperties}>
              {uiText("只有勾选的模型会出现在模型选择器中。")}
            </div>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "flex-end",
              "gap": "9px"
            } as CSSProperties}>
              <button type="button" onClick={values.v?.subRelogin} className={["hbs-configuration-127"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "28px",
                "padding": "0 13px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "12px",
                "color": "var(--text-secondary)",
                "border": "1px solid var(--border-strong)",
                "marginRight": "auto"
              } as CSSProperties}>
                {uiText("重新授权")}
              </button>
              <button type="button" onClick={values.v?.subClose} className={["hbs-configuration-127"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "28px",
                "padding": "0 13px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "12px",
                "color": "var(--text-secondary)",
                "border": "1px solid var(--border-strong)"
              } as CSSProperties}>
                {uiText("取消")}
              </button>
              <button type="button" onClick={values.v?.subSaveWl} className={["hbs-configuration-128"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "28px",
                "padding": "0 13px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "12px",
                "fontWeight": "500",
                "background": "var(--accent)",
                "color": "var(--accent-contrast)"
              } as CSSProperties}>
                {uiText("保存")}
              </button>
            </div>
          </>}
          {Boolean(values.v?.subIsWait) && <>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "9px"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.2" strokeLinecap="round" style={{
                "flex": "none",
                "animation": "hbsSpin 1s linear infinite"
              } as CSSProperties}>
                <path d="M21 12a9 9 0 1 1-6.219-8.56" />
              </svg>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "fontSize": "12.5px",
                "color": "var(--text-primary)"
              } as CSSProperties}>
                {uiText("等待 ") + (values.v?.subName ?? '') + uiText(" 授权页返回…")}
              </span>
            </div>
            <div style={{
              "padding": "11px 13px",
              "borderRadius": "10px",
              "background": "var(--code-bg)",
              "display": "flex",
              "flexDirection": "column",
              "gap": "5px"
            } as CSSProperties}>
              <span style={{
                "fontSize": "11px",
                "color": "var(--text-tertiary)"
              } as CSSProperties}>
                {uiText("如果浏览器要求核对配对码")}
              </span>
              <span style={{
                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                "fontSize": "17px",
                "letterSpacing": "2px",
                "color": "var(--text-primary)"
              } as CSSProperties}>
                {values.v?.subCode}
              </span>
            </div>
            <div style={{
              "fontSize": "11.5px",
              "lineHeight": "1.7",
              "color": "var(--text-tertiary)",
              "textWrap": "pretty"
            } as CSSProperties}>
              {uiText("授权页没有自动打开？回到上一步再点一次「在浏览器中授权」。")}
            </div>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "flex-end",
              "gap": "9px"
            } as CSSProperties}>
              <button type="button" onClick={values.v?.subBack} className={["hbs-configuration-129"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "28px",
                "padding": "0 13px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "12px",
                "color": "var(--text-secondary)",
                "border": "1px solid var(--border-strong)"
              } as CSSProperties}>
                {uiText("上一步")}
              </button>
              <button type="button" onClick={values.v?.subFinish} className={["hbs-configuration-130"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "28px",
                "padding": "0 13px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "12px",
                "fontWeight": "500",
                "background": "var(--accent)",
                "color": "var(--accent-contrast)"
              } as CSSProperties}>
                {uiText("我已在浏览器中完成")}
              </button>
            </div>
          </>}
          {Boolean(values.v?.subIsDone) && <>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "gap": "9px"
            } as CSSProperties}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--success)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{
                "flex": "none"
              } as CSSProperties}>
                <path d="M20 6 9 17l-5-5" />
              </svg>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "fontSize": "12.5px",
                "color": "var(--text-primary)"
              } as CSSProperties}>
                {(values.v?.subName ?? '') + uiText(" 授权成功")}
              </span>
            </div>
            <div style={{
              "display": "flex",
              "flexDirection": "column",
              "gap": "7px",
              "padding": "11px 13px",
              "borderRadius": "10px",
              "background": "var(--code-bg)",
              "fontSize": "11.5px",
              "lineHeight": "1.6",
              "color": "var(--text-secondary)"
            } as CSSProperties}>
              <div style={{
                "display": "flex",
                "gap": "10px"
              } as CSSProperties}>
                <span style={{
                  "flex": "none",
                  "width": "64px",
                  "color": "var(--text-tertiary)"
                } as CSSProperties}>
                  {uiText("令牌")}
                </span>
                <span style={{
                  "flex": "1",
                  "minWidth": "0",
                  "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                  "overflowWrap": "anywhere"
                } as CSSProperties}>
                  {"sk-oauth-••••••••••••4f2c"}
                </span>
              </div>
              <div style={{
                "display": "flex",
                "gap": "10px"
              } as CSSProperties}>
                <span style={{
                  "flex": "none",
                  "width": "64px",
                  "color": "var(--text-tertiary)"
                } as CSSProperties}>
                  {uiText("存放位置")}
                </span>
                <span style={{
                  "flex": "1",
                  "minWidth": "0"
                } as CSSProperties}>
                  {uiText("本机受保护存储")}
                </span>
              </div>
              <div style={{
                "display": "flex",
                "gap": "10px"
              } as CSSProperties}>
                <span style={{
                  "flex": "none",
                  "width": "64px",
                  "color": "var(--text-tertiary)"
                } as CSSProperties}>
                  {uiText("额度")}
                </span>
                <span style={{
                  "flex": "1",
                  "minWidth": "0"
                } as CSSProperties}>
                  {uiText("由厂商侧计费，鸿宝书只读用量")}
                </span>
              </div>
            </div>
            <div style={{
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "flex-end",
              "gap": "9px"
            } as CSSProperties}>
              <button type="button" onClick={values.v?.subSave} className={["hbs-configuration-131"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "28px",
                "padding": "0 13px",
                "borderRadius": "7px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "12px",
                "fontWeight": "500",
                "background": "var(--accent)",
                "color": "var(--accent-contrast)"
              } as CSSProperties}>
                {uiText("完成")}
              </button>
            </div>
          </>}
        </div>
      </>}
      {Boolean(values.v?.edShow) && <>
        <div aria-hidden="true" onClick={values.v?.edClose} style={{
          "position": "fixed",
          "inset": "0",
          "zIndex": "128",
          "background": "rgba(15,23,42,0.32)"
        } as CSSProperties} />
        <div ref={edModal.rootRef} onKeyDownCapture={edModal.onKeyDownCapture} onKeyDown={edModal.onKeyDown} tabIndex={-1} aria-modal="true" data-hbs-modal="ed" data-screen-label="编辑浮层" role="dialog" aria-label={values.v?.edLabel ?? uiText("编辑浮层")} style={{
          "position": "fixed",
          "left": "50%",
          "top": values.v?.edPlainFields ? "max(6vh, 50% - 400px)" : "50%",
          "transform": values.v?.edPlainFields ? "translateX(-50%)" : "translate(-50%,-50%)",
          "width": values.v?.edCompact ? "min(480px,92vw)" : "min(940px,92vw)",
          "height": values.v?.edCompact || (values.v?.edPlainFields && !values.v.edShowDoc) ? "auto" : "min(800px,88vh)",
          "maxHeight": values.v?.edPlainFields ? "min(800px,88vh)" : "88vh",
          "display": "flex",
          "flexDirection": "column",
          "background": "var(--surface-elevated)",
          "borderRadius": "16px",
          "border": "1px solid var(--border-subtle)",
          "boxShadow": "var(--shadow-float)",
          "zIndex": "129",
          "overflow": "hidden"
        } as CSSProperties}>
          <div style={{
            "flex": "none",
            "height": "46px",
            "display": "flex",
            "alignItems": "center",
            "gap": "9px",
            "padding": "0 14px",
            "borderBottom": "1px solid var(--border-subtle)"
          } as CSSProperties}>
            <span style={{
              "flex": "0 1 auto",
              "minWidth": "0",
              "fontSize": "13px",
              "fontWeight": "600",
              "color": "var(--text-primary)",
              "whiteSpace": "nowrap",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "maxWidth": "360px"
            } as CSSProperties}>
              {values.v?.edCrumb}
            </span>
            {slots.EditorTag ? slots.EditorTag() : <span data-hbs-tooltip={values.v?.edPlainFields && typeof values.v.edTag === 'string' ? values.v.edTag : undefined} style={{
              "flex": "0 1 auto",
              "minWidth": "0",
              "overflow": "hidden",
              "textOverflow": "ellipsis",
              "height": "17px",
              "padding": "0 7px",
              "borderRadius": "5px",
              "fontSize": "10.5px",
              "lineHeight": "17px",
              "background": "var(--code-bg)",
              "color": "var(--text-tertiary)",
              "whiteSpace": "nowrap"
            } as CSSProperties}>
              {values.v?.edTag}
            </span>}
            <div style={{
              "flex": "1",
              "minWidth": "8px"
            } as CSSProperties} />
            {(values.v?.edHeadActs ?? []).map((ha, index78) => <Fragment key={index78}>
              <button type="button" disabled={ha?.disabled} onClick={ha?.click} className={["hbs-configuration-132"].filter(Boolean).join(' ')} style={{
                "flex": "none",
                "height": "25px",
                "padding": "0 11px",
                "borderRadius": "6px",
                "display": "flex",
                "alignItems": "center",
                "cursor": "pointer",
                "fontSize": "11.5px",
                "fontWeight": ha?.w,
                "color": ha?.fg,
                "background": ha?.bg,
                "border": ha?.bd,
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {ha?.label}
              </button>
            </Fragment>)}
            <button ref={edModal.closeRef} type="button" disabled={values.v?.edBusy} aria-label={uiText("关闭")} data-hbs-tooltip={uiText("关闭")} onClick={values.v?.edClose} className={["hbs-configuration-133"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "25px",
              "height": "25px",
              "borderRadius": "6px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          {Boolean(values.v?.edHasTabs) && <>
            <div role="tablist" style={{
              "flex": "none",
              "height": "38px",
              "display": "flex",
              "alignItems": "center",
              "gap": "4px",
              "padding": "0 12px",
              "borderBottom": "1px solid var(--border-subtle)"
            } as CSSProperties}>
              {(values.v?.edTabs ?? []).map((et, index79) => <Fragment key={index79}>
                <button type="button" role="tab" aria-selected={et?.on as React.AriaAttributes["aria-selected"]} onClick={et?.click} className={["hbs-configuration-134"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "height": "30px",
                  "padding": "0 12px",
                  "borderRadius": "7px",
                  "display": "flex",
                  "alignItems": "center",
                  "cursor": "pointer",
                  "fontSize": "12px",
                  "fontWeight": et?.weight,
                  "color": et?.fg,
                  "background": et?.bg,
                  "whiteSpace": "nowrap"
                } as CSSProperties}>
                  {et?.name}
                </button>
              </Fragment>)}
            </div>
          </>}
          <div style={{
            "flex": values.v?.edPlainFields && !values.v.edShowDoc ? "0 1 auto" : "1",
            "minHeight": "0",
            "overflowY": values.v?.edDocumentFill ? "hidden" : "auto",
            "overflowX": "hidden"
          } as CSSProperties}>
            {Boolean(values.v?.edShowMeta) && <>
              {Boolean(values.v?.edHasNote) && <>
                <div style={{
                  "padding": "11px 14px 0"
                } as CSSProperties}>
                  <div style={{
                    "fontSize": "11.5px",
                    "lineHeight": "1.6",
                    "color": "var(--accent)",
                    "background": values.v?.edNoteBg,
                    "borderRadius": "9px",
                    "padding": "8px 11px",
                    "textWrap": "pretty"
                  } as CSSProperties}>
                    {values.v?.edNote}
                  </div>
                </div>
              </>}
              <div style={{
                "padding": "12px 14px 0"
              } as CSSProperties}>
                {(values.v?.edMetas ?? []).map((em, index80) => <Fragment key={index80}>
                  <div className={values.v?.edPlainFields ? 'hbs-document-field' : undefined} style={{
                    "padding": "10px 2px",
                    "borderBottom": "1px solid var(--border-subtle)"
                  } as CSSProperties}>
                    <div style={{
                      "display": "flex",
                      "alignItems": "flex-start",
                      "gap": "14px"
                    } as CSSProperties}>
                      <div style={{
                        "flex": "none",
                        "width": "96px",
                        "display": "flex",
                        "flexDirection": "column",
                        "gap": "2px"
                      } as CSSProperties}>
                        <span style={{
                          "fontSize": "11.5px",
                          "color": "var(--text-tertiary)"
                        } as CSSProperties}>
                          {em?.label}
                        </span>
                        <span style={{
                          "fontSize": "10.5px",
                          "color": em?.resColor
                        } as CSSProperties}>
                          {em?.res}
                        </span>
                      </div>
                      <div style={{
                        "flex": "1",
                        "minWidth": "0",
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "8px",
                        "flexWrap": "wrap"
                      } as CSSProperties}>
                        {Boolean(em?.isArea) && <>
                          <textarea rows={values.v?.edPlainFields ? 1 : undefined} value={em?.text as React.ComponentProps<"textarea">["value"]} onChange={em?.change} placeholder={em?.ph as React.ComponentProps<"textarea">["placeholder"]} aria-label={em?.label as React.AriaAttributes["aria-label"]} className={["hbs-configuration-135"].filter(Boolean).join(' ')} style={values.v?.edPlainFields ? undefined : {
                            "display": "block",
                            "flex": "1",
                            "minWidth": "min(100%, 180px)",
                            "minHeight": "44px",
                            "resize": "vertical",
                            "borderRadius": "8px",
                            "background": "var(--surface-2)",
                            "border": "1px solid var(--border-subtle)",
                            "outline": "none",
                            "padding": "8px 10px",
                            "fontSize": "12.5px",
                            "lineHeight": "1.7",
                            "color": "var(--text-primary)",
                            "fontFamily": em?.font
                          } as CSSProperties} />
                        </>}
                        {Boolean(em?.isLine) && <>
                          <input type={em?.inputType ?? 'text'} value={em?.text as React.ComponentProps<"input">["value"]} onChange={em?.change} placeholder={em?.ph as React.ComponentProps<"input">["placeholder"]} aria-label={em?.label as React.AriaAttributes["aria-label"]} className={["hbs-configuration-136"].filter(Boolean).join(' ')} style={values.v?.edPlainFields ? undefined : {
                            "flex": "1",
                            "minWidth": "min(100%, 180px)",
                            "height": "32px",
                            "borderRadius": "8px",
                            "background": "var(--surface-2)",
                            "border": "1px solid var(--border-subtle)",
                            "outline": "none",
                            "padding": "0 10px",
                            "fontSize": "12.5px",
                            "color": "var(--text-primary)",
                            "fontFamily": em?.font
                          } as CSSProperties} />
                        </>}
                        {Boolean(em?.isRO) && <>
                          <span style={{
                            "flex": "1",
                            "minWidth": "min(100%, 120px)",
                            "overflowWrap": "anywhere",
                            "fontSize": "12.5px",
                            "lineHeight": "1.7",
                            "color": "var(--text-secondary)",
                            "fontFamily": em?.font,
                            "textWrap": "pretty"
                          } as CSSProperties}>
                            {em?.text}
                          </span>
                        </>}
                        {Boolean(em?.hasSegs) && <>
                          <div style={{
                            "flex": "none",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "2px"
                          } as CSSProperties}>
                            {(em?.segs ?? []).map((es, index81) => <Fragment key={index81}>
                              <button type="button" role="radio" aria-checked={es?.on as React.AriaAttributes["aria-checked"]} onClick={es?.click} style={{
                                "height": "25px",
                                "padding": "0 9px",
                                "borderRadius": "6px",
                                "display": "flex",
                                "alignItems": "center",
                                "cursor": "pointer",
                                "fontSize": "11.5px",
                                "fontWeight": es?.weight,
                                "color": es?.color,
                                "background": es?.bg,
                                "whiteSpace": "nowrap",
                                "fontFamily": em?.font
                              } as CSSProperties}>
                                {es?.name}
                              </button>
                            </Fragment>)}
                          </div>
                        </>}
                        {Boolean(em?.hasChips) && <>
                          <div style={{
                            "flex": "1",
                            "minWidth": "180px",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "4px",
                            "flexWrap": "wrap"
                          } as CSSProperties}>
                            {(em?.chips ?? []).map((ec, index82) => <Fragment key={index82}>
                              <button type="button" role="checkbox" aria-checked={ec?.on as React.AriaAttributes["aria-checked"]} onClick={ec?.click} className={["hbs-configuration-137"].filter(Boolean).join(' ')} style={{
                                "flex": "0 0 auto",
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "4px",
                                "height": "23px",
                                "padding": "0 8px",
                                "borderRadius": "6px",
                                "cursor": "pointer",
                                "fontSize": "11.5px",
                                "background": ec?.bg,
                                "color": ec?.color,
                                "border": ec?.border,
                                "boxSizing": "border-box",
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                {Boolean(ec?.agent) && <>
                                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-label={uiText("给智能体的角色槽位")} style={{
                                    "flex": "none"
                                  } as CSSProperties}>
                                    <circle cx="12" cy="12" r="3" />
                                    <path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2" />
                                  </svg>
                                </>}
                                <span>
                                  {ec?.name}
                                </span>
                              </button>
                            </Fragment>)}
                          </div>
                        </>}
                        {Boolean(em?.hasInput) && <>
                          <input value={em?.inputVal as React.ComponentProps<"input">["value"]} onChange={em?.inputChange} placeholder={em?.inputPh as React.ComponentProps<"input">["placeholder"]} aria-label={em?.label as React.AriaAttributes["aria-label"]} className={["hbs-configuration-138"].filter(Boolean).join(' ')} style={{
                            "flex": "none",
                            "width": em?.inputW,
                            "height": "26px",
                            "borderRadius": "6px",
                            "background": "var(--surface-2)",
                            "border": "1px solid var(--border-subtle)",
                            "outline": "none",
                            "padding": "0 9px",
                            "fontSize": "11.5px",
                            "color": "var(--text-primary)",
                            "fontFamily": "inherit"
                          } as CSSProperties} />
                        </>}
                        {Boolean(em?.hasTagLike) && <>
                          <div style={{
                            "flex": "1",
                            "minWidth": "180px",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "5px",
                            "flexWrap": "wrap"
                          } as CSSProperties}>
                            {(em?.tagChips ?? []).map((tc, index83) => <Fragment key={index83}>
                              <span className={["hbs-row"].filter(Boolean).join(' ')} style={{
                                "flex": "none",
                                "display": "flex",
                                "alignItems": "center",
                                "height": "23px",
                                "padding": "0 8px",
                                "borderRadius": "6px",
                                "fontSize": "11.5px",
                                "background": "var(--accent-soft)",
                                "color": "var(--accent)",
                                "fontFamily": em?.tagFont,
                                "whiteSpace": "nowrap"
                              } as CSSProperties}>
                                <span>
                                  {tc?.name}
                                </span>
                                <button type="button" aria-label={tc?.aria as React.AriaAttributes["aria-label"]} onClick={tc?.remove} className={["hbs-chipx", "hbs-configuration-139"].filter(Boolean).join(' ')} style={{
                                  "flex": "none",
                                  "height": "14px",
                                  "borderRadius": "4px",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "justifyContent": "center",
                                  "cursor": "pointer",
                                  "color": "currentColor"
                                } as CSSProperties}>
                                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
                                    <path d="M18 6 6 18M6 6l12 12" />
                                  </svg>
                                </button>
                              </span>
                            </Fragment>)}
                            {Boolean(em?.hasTagPicker) && <>
                              <div data-pop={em?.tagPicker?.popKey} style={{
                                "position": "relative",
                                "flex": "none"
                              } as CSSProperties}>
                                <button type="button" onClick={em?.tagPicker?.openClick} aria-expanded={em?.tagPicker?.open as React.AriaAttributes["aria-expanded"]} aria-label={uiText("从名单里添加工具")} className={["hbs-configuration-140"].filter(Boolean).join(' ')} style={{
                                  "width": "23px",
                                  "height": "23px",
                                  "borderRadius": "6px",
                                  "border": "1px dashed var(--border-strong)",
                                  "display": "flex",
                                  "alignItems": "center",
                                  "justifyContent": "center",
                                  "cursor": "pointer",
                                  "color": "var(--text-tertiary)",
                                  "boxSizing": "border-box"
                                } as CSSProperties}>
                                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                                    <path d="M12 5v14M5 12h14" />
                                  </svg>
                                </button>
                                {Boolean(em?.tagPicker?.open) && <>
                                  <AnchoredPopup onDismiss={em?.tagPicker?.close} initialFocus="input:not(:disabled), textarea:not(:disabled)" role="dialog" aria-label={uiText("添加哪个工具")} style={{
                                    "position": "absolute",
                                    "left": "0",
                                    "top": "calc(100% + 5px)",
                                    "width": "268px",
                                    "background": "var(--surface-elevated)",
                                    "border": "1px solid var(--border-subtle)",
                                    "borderRadius": "12px",
                                    "boxShadow": "var(--shadow-pop)",
                                    "padding": "6px",
                                    "zIndex": "46"
                                  } as CSSProperties}>
                                    <SearchField type="text" shellClassName="hbs-config-search hbs-config-list-search" autoFocus value={String(em?.tagPicker?.q ?? "")} onValueChange={value => em?.tagPicker?.qInput?.(value)} placeholder={uiText("搜索工具")} aria-label={uiText("搜索工具")} />
                                    <div style={{
                                      "maxHeight": "236px",
                                      "overflowY": "auto",
                                      "marginTop": "4px"
                                    } as CSSProperties}>
                                      {(em?.tagPicker?.groups ?? []).map((tg, index84) => <Fragment key={index84}>
                                        <div>
                                          <div style={{
                                            "fontSize": "10.5px",
                                            "color": "var(--text-faint)",
                                            "padding": "6px 8px 2px 8px"
                                          } as CSSProperties}>
                                            {tg?.extName}
                                          </div>
                                          {(tg?.rows ?? []).map((tr, index85) => <Fragment key={index85}>
                                            <button type="button" role="menuitemcheckbox" aria-checked={tr?.active as React.AriaAttributes["aria-checked"]} onClick={tr?.click} className={["hbs-configuration-141"].filter(Boolean).join(' ')} style={{
                                              "display": "flex",
                                              "alignItems": "baseline",
                                              "gap": "8px",
                                              "width": "100%",
                                              "minHeight": "28px",
                                              "padding": "2px 8px",
                                              "borderRadius": "6px",
                                              "cursor": "pointer",
                                              "fontSize": "12px",
                                              "color": tr?.rowColor
                                            } as CSSProperties}>
                                              <span style={{
                                                "flex": "none",
                                                "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                                              } as CSSProperties}>
                                                {tr?.name}
                                              </span>
                                              <span style={{
                                                "flex": "1",
                                                "minWidth": "0",
                                                "textAlign": "left",
                                                "fontSize": "10.5px",
                                                "color": "var(--text-faint)",
                                                "overflow": "hidden",
                                                "textOverflow": "ellipsis",
                                                "whiteSpace": "nowrap"
                                              } as CSSProperties}>
                                                {tr?.desc}
                                              </span>
                                              <span style={{
                                                "flex": "none",
                                                "fontSize": "11px"
                                              } as CSSProperties}>
                                                {tr?.tick}
                                              </span>
                                            </button>
                                          </Fragment>)}
                                        </div>
                                      </Fragment>)}
                                      {Boolean(em?.tagPicker?.noHit) && <>
                                        <div style={{
                                          "display": "flex",
                                          "alignItems": "center",
                                          "height": "36px",
                                          "padding": "0 8px",
                                          "fontSize": "11.5px",
                                          "color": "var(--text-faint)"
                                        } as CSSProperties}>
                                          {uiText("没有匹配的工具")}
                                        </div>
                                      </>}
                                    </div>
                                  </AnchoredPopup>
                                </>}
                              </div>
                            </>}
                            {Boolean(em?.hasTagInput) && <>
                              <input value={em?.tagInput?.value as React.ComponentProps<"input">["value"]} onChange={em?.tagInput?.change} onKeyDown={em?.tagInput?.key} placeholder={em?.tagInput?.ph as React.ComponentProps<"input">["placeholder"]} aria-label={uiText("加一个触发词")} className={["hbs-configuration-142"].filter(Boolean).join(' ')} style={{
                                "flex": "none",
                                "width": em?.tagInput?.w,
                                "height": "23px",
                                "borderRadius": "6px",
                                "background": "var(--surface-2)",
                                "border": "1px dashed var(--border-strong)",
                                "outline": "none",
                                "padding": "0 8px",
                                "fontSize": "11.5px",
                                "color": "var(--text-primary)",
                                "fontFamily": "inherit",
                                "boxSizing": "border-box"
                              } as CSSProperties} />
                            </>}
                            {Boolean(em?.tagEmptyOn) && <>
                              <span style={{
                                "flex": "none",
                                "fontSize": "11px",
                                "color": "var(--text-faint)"
                              } as CSSProperties}>
                                {em?.tagEmpty}
                              </span>
                            </>}
                          </div>
                        </>}
                      </div>
                      <span style={{
                        "flex": "none",
                        "width": "78px",
                        "textAlign": "right",
                        "fontSize": "11.5px",
                        "color": "var(--text-secondary)",
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                        "fontVariantNumeric": "tabular-nums"
                      } as CSSProperties}>
                        {em?.tok}
                      </span>
                    </div>
                    {Boolean(em?.hasHint) && <>
                      <div style={{
                        "display": "flex",
                        "flexDirection": "column",
                        "gap": "2px",
                        "padding": "7px 78px 1px 110px"
                      } as CSSProperties}>
                        {(em?.hintLines ?? []).map((hl, index86) => <Fragment key={index86}>
                          <span style={{
                            "fontSize": "11px",
                            "lineHeight": "1.65",
                            "color": "var(--text-faint)",
                            "textWrap": "pretty"
                          } as CSSProperties}>
                            {hl?.t}
                          </span>
                        </Fragment>)}
                      </div>
                    </>}
                  </div>
                </Fragment>)}
                {values.v?.edMetadataContent}
              </div>
              {Boolean(values.v?.edHasFiles) && <>
                <div style={{
                  "padding": "16px 16px 26px"
                } as CSSProperties}>
                  <div style={{
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "8px",
                    "paddingBottom": "8px"
                  } as CSSProperties}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{
                      "flex": "none"
                    } as CSSProperties}>
                      <path d="M13.234 20.252 21 12.3a2.83 2.83 0 0 0 0-4 2.83 2.83 0 0 0-4 0l-8.94 9.06a4.24 4.24 0 0 0 0 6 4.24 4.24 0 0 0 6 0l8.24-8.35" />
                    </svg>
                    <span style={{
                      "flex": "1",
                      "minWidth": "0",
                      "fontSize": "11.5px",
                      "color": "var(--text-tertiary)"
                    } as CSSProperties}>
                      {uiText("附带文件")}
                    </span>
                    <span style={{
                      "flex": "none",
                      "fontSize": "11.5px",
                      "color": "var(--text-faint)"
                    } as CSSProperties}>
                      {values.v?.edFilesMeta}
                    </span>
                  </div>
                  <div style={{
                    "display": "flex",
                    "flexDirection": "column",
                    "gap": "1px"
                  } as CSSProperties}>
                    {(values.v?.edFiles ?? []).map((ef, index87) => <Fragment key={index87}>
                      <button type="button" onClick={ef?.click} className={["hbs-configuration-143"].filter(Boolean).join(' ')} style={{
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "10px",
                        "height": "32px",
                        "padding": "0 9px",
                        "borderRadius": "7px",
                        "cursor": "pointer",
                        "textAlign": "left",
                        "background": "transparent",
                        "border": "none",
                        "width": "100%"
                      } as CSSProperties}>
                        <span style={{
                          "flex": "1",
                          "minWidth": "0",
                          "fontSize": "12.5px",
                          "color": "var(--text-primary)",
                          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                          "overflow": "hidden",
                          "textOverflow": "ellipsis",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {ef?.name}
                        </span>
                        <span style={{
                          "flex": "none",
                          "fontSize": "11px",
                          "color": "var(--text-faint)",
                          "fontVariantNumeric": "tabular-nums"
                        } as CSSProperties}>
                          {ef?.size}
                        </span>
                      </button>
                    </Fragment>)}
                  </div>
                  <button type="button" onClick={values.v?.edFileAdd} className={["hbs-configuration-144"].filter(Boolean).join(' ')} style={{
                    "display": "flex",
                    "alignItems": "center",
                    "height": "30px",
                    "marginTop": "3px",
                    "padding": "0 9px",
                    "borderRadius": "7px",
                    "cursor": "pointer",
                    "fontSize": "11.5px",
                    "color": "var(--text-secondary)",
                    "background": "transparent",
                    "border": "1px dashed var(--border-strong)"
                  } as CSSProperties}>
                    {uiText("＋ 添加文件")}
                  </button>
                  <div style={{
                    "display": "flex",
                    "flexDirection": "column",
                    "gap": "2px",
                    "paddingTop": "9px"
                  } as CSSProperties}>
                    {(values.v?.edFilesHint ?? []).map((fh, index88) => <Fragment key={index88}>
                      <span style={{
                        "fontSize": "11px",
                        "lineHeight": "1.65",
                        "color": "var(--text-faint)",
                        "textWrap": "pretty"
                      } as CSSProperties}>
                        {fh?.t}
                      </span>
                    </Fragment>)}
                  </div>
                </div>
              </>}
            </>}
            {Boolean(values.v?.edShowDoc) && <>
              <div style={{
                "maxWidth": values.v?.edDocumentFill ? "none" : "640px",
                "height": values.v?.edDocumentFill ? "100%" : undefined,
                "margin": values.v?.edDocumentFill ? "0" : "0 auto",
                "padding": values.v?.edDocumentFill ? "0" : "18px 0 26px"
              } as CSSProperties}>
                {slots.EditorDocument ? slots.EditorDocument() : (values.v?.edDoc ?? []).map((db, index89) => <Fragment key={index89}>
                  <div className={["hbs-block"].filter(Boolean).join(' ')} style={{
                    "display": "flex",
                    "alignItems": "flex-start",
                    "gap": "0"
                  } as CSSProperties}>
                    <div data-reveal="row" style={{
                      "flex": "none",
                      "width": "14px",
                      "paddingTop": "9px",
                      "opacity": "0.55",
                      "transition": "opacity 140ms ease"
                    } as CSSProperties}>
                      <svg width="8" height="12" viewBox="0 0 8 12" fill="var(--text-faint)">
                        <circle cx="2" cy="2" r="1" />
                        <circle cx="6" cy="2" r="1" />
                        <circle cx="2" cy="6" r="1" />
                        <circle cx="6" cy="6" r="1" />
                        <circle cx="2" cy="10" r="1" />
                        <circle cx="6" cy="10" r="1" />
                      </svg>
                    </div>
                    <div style={{
                      "flex": "1",
                      "minWidth": "0"
                    } as CSSProperties}>
                      {Boolean(db?.isUL) && <>
                        <div style={{
                          "padding": "2px 0 8px"
                        } as CSSProperties}>
                          {(db?.items ?? []).map((di, index90) => <Fragment key={index90}>
                            <div style={{
                              "display": "flex",
                              "alignItems": "baseline",
                              "gap": "9px"
                            } as CSSProperties}>
                              <span style={{
                                "flex": "none",
                                "fontSize": "13px",
                                "color": "var(--text-faint)"
                              } as CSSProperties}>
                                {"·"}
                              </span>
                              <input value={di?.text as React.ComponentProps<"input">["value"]} onChange={di?.change} readOnly={db?.ro as React.ComponentProps<"input">["readOnly"]} aria-label={uiText("列表项")} className={["hbs-configuration-145"].filter(Boolean).join(' ')} style={{
                                "flex": "1",
                                "minWidth": "0",
                                "height": "28px",
                                "border": "none",
                                "background": "transparent",
                                "outline": "none",
                                "fontSize": "13px",
                                "color": "var(--text-primary)",
                                "fontFamily": "inherit"
                              } as CSSProperties} />
                            </div>
                          </Fragment>)}
                        </div>
                      </>}
                      {Boolean(db?.isH) && <>
                        <textarea value={db?.text as React.ComponentProps<"textarea">["value"]} onChange={db?.change} readOnly={db?.ro as React.ComponentProps<"textarea">["readOnly"]} placeholder={(db?.ph ?? uiText('模块正文')) as React.ComponentProps<"textarea">["placeholder"]} aria-label={uiText("标题块")} className={["hbs-configuration-146"].filter(Boolean).join(' ')} style={{
                          "display": "block",
                          "width": "100%",
                          "minHeight": "34px",
                          "fieldSizing": "content",
                          "resize": "none",
                          "border": "none",
                          "background": "transparent",
                          "outline": "none",
                          "padding": "5px 0 3px",
                          "fontSize": "15px",
                          "fontWeight": "600",
                          "lineHeight": "1.5",
                          "color": "var(--text-primary)",
                          "fontFamily": "inherit"
                        } as CSSProperties} />
                      </>}
                      {Boolean(db?.isP) && <>
                        <textarea value={db?.text as React.ComponentProps<"textarea">["value"]} onChange={db?.change} readOnly={db?.ro as React.ComponentProps<"textarea">["readOnly"]} placeholder={(db?.ph ?? uiText('模块正文')) as React.ComponentProps<"textarea">["placeholder"]} aria-label={uiText("段落块")} className={["hbs-configuration-147"].filter(Boolean).join(' ')} style={{
                          "display": "block",
                          "width": "100%",
                          "minHeight": "32px",
                          "fieldSizing": "content",
                          "resize": "none",
                          "border": "none",
                          "background": "transparent",
                          "outline": "none",
                          "padding": "4px 0",
                          "fontSize": "13px",
                          "lineHeight": "1.85",
                          "color": "var(--text-secondary)",
                          "fontFamily": "inherit"
                        } as CSSProperties} />
                      </>}
                      {Boolean(db?.isQ) && <>
                        <div style={{
                          "borderLeft": "2px solid var(--accent)",
                          "paddingLeft": "11px",
                          "margin": "4px 0 8px"
                        } as CSSProperties}>
                          <textarea value={db?.text as React.ComponentProps<"textarea">["value"]} onChange={db?.change} readOnly={db?.ro as React.ComponentProps<"textarea">["readOnly"]} aria-label={uiText("引用块")} className={["hbs-configuration-148"].filter(Boolean).join(' ')} style={{
                            "display": "block",
                            "width": "100%",
                            "minHeight": "32px",
                            "fieldSizing": "content",
                            "resize": "none",
                            "border": "none",
                            "background": "transparent",
                            "outline": "none",
                            "padding": "2px 0",
                            "fontSize": "13px",
                            "lineHeight": "1.85",
                            "color": "var(--text-tertiary)",
                            "fontFamily": "inherit"
                          } as CSSProperties} />
                        </div>
                      </>}
                    </div>
                  </div>
                </Fragment>)}
              </div>
            </>}
          </div>
          {Boolean(values.v?.edHasFoot) && <>
            <div style={{
              "flex": "none",
              "height": values.v?.edCompact ? "auto" : "52px",
              "display": "flex",
              "flexWrap": values.v?.edCompact ? "wrap" : "nowrap",
              "alignItems": "center",
              "gap": "9px",
              "padding": values.v?.edCompact ? "12px 14px" : "0 14px",
              "borderTop": "1px solid var(--border-subtle)"
            } as CSSProperties}>
              <span style={{
                "flex": "1",
                "minWidth": "0",
                "fontSize": "11.5px",
                "color": "var(--text-faint)",
                "overflow": "hidden",
                "textOverflow": "ellipsis",
                "whiteSpace": "nowrap"
              } as CSSProperties}>
                {values.v?.edFootHint}
              </span>
              {(values.v?.edActs ?? []).map((ea, index91) => <Fragment key={index91}>
                <button type="button" disabled={ea?.disabled} onClick={ea?.click} className={["hbs-configuration-149"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "height": "28px",
                  "padding": "0 14px",
                  "borderRadius": "7px",
                  "display": "flex",
                  "alignItems": "center",
                  "cursor": "pointer",
                  "whiteSpace": "nowrap",
                  "fontSize": "12px",
                  "fontWeight": ea?.w,
                  "background": ea?.bg,
                  "color": ea?.fg,
                  "border": ea?.bd
                } as CSSProperties}>
                  {ea?.label}
                </button>
              </Fragment>)}
            </div>
          </>}
        </div>
      </>}
      {Boolean(values.v?.apiOpen) && <>
        <div aria-hidden="true" onClick={values.v?.apiClose} style={{
          "position": "fixed",
          "inset": "0",
          "zIndex": "124",
          "background": "rgba(0,0,0,0.30)"
        } as CSSProperties} />
        <div ref={apiModal.rootRef} onKeyDownCapture={apiModal.onKeyDownCapture} onKeyDown={apiModal.onKeyDown} tabIndex={-1} aria-modal="true" data-hbs-modal="api" data-screen-label="API 渠道设置" role="dialog" aria-label={uiText("API 渠道设置")} style={{
          "position": "fixed",
          "left": "50%",
          "top": "50%",
          "transform": "translate(-50%,-50%)",
          "width": "min(880px,92vw)",
          "maxHeight": "86vh",
          "display": "flex",
          "flexDirection": "column",
          "background": "var(--surface-elevated)",
          "borderRadius": "16px",
          "border": "1px solid var(--border-subtle)",
          "boxShadow": "var(--shadow-pop)",
          "zIndex": "125",
          "overflow": "hidden"
        } as CSSProperties}>
          <div style={{
            "flex": "none",
            "display": "flex",
            "alignItems": "center",
            "gap": "10px",
            "padding": "15px 18px 4px"
          } as CSSProperties}>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "fontSize": "13px",
              "fontWeight": "600",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {uiText("API 渠道设置")}
            </span>
            <button ref={apiModal.closeRef} type="button" aria-label={uiText("关闭")} data-hbs-tooltip={uiText("关闭")} onClick={values.v?.apiClose} className={["hbs-configuration-150"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "26px",
              "height": "26px",
              "borderRadius": "7px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          <div style={{
            "flex": "none",
            "fontSize": "11.5px",
            "lineHeight": "1.6",
            "color": "var(--text-tertiary)",
            "padding": "0 18px 12px",
            "textWrap": "pretty"
          } as CSSProperties}>
            {values.v?.apiSub}
          </div>
          <div style={{
            "flex": "1",
            "minHeight": "0",
            "display": "grid",
            "gridTemplateColumns": "172px minmax(0,1fr)",
            "gap": "18px",
            "padding": "0 18px 18px",
            "overflow": "hidden"
          } as CSSProperties}>
            <div style={{
              "minWidth": "0",
              "overflowY": "auto",
              "overflowX": "hidden"
            } as CSSProperties}>
              {(values.v?.apiProvs ?? []).map((ap, index92) => <Fragment key={index92}>
                <button type="button" role="radio" aria-checked={ap?.on as React.AriaAttributes["aria-checked"]} onClick={ap?.click} className={["hbs-configuration-151"].filter(Boolean).join(' ')} style={{
                  "width": "100%",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "8px",
                  "height": "32px",
                  "padding": "0 9px",
                  "marginBottom": "2px",
                  "borderRadius": "7px",
                  "cursor": "pointer",
                  "background": ap?.bg
                } as CSSProperties}>
                  {ap?.pid && slots.FileIcon?.({ pid: ap.pid, size: 16 })}
                  <span style={{
                    "flex": "none",
                    "width": "6px",
                    "height": "6px",
                    "borderRadius": "50%",
                    "background": ap?.dot
                  } as CSSProperties} />
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "textAlign": "left",
                    "fontSize": "12.5px",
                    "color": "var(--text-primary)",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {ap?.name}
                  </span>
                </button>
              </Fragment>)}
              <button type="button" onClick={values.v?.apiAddProv} aria-label={uiText("添加服务商")} className={["hbs-configuration-152"].filter(Boolean).join(' ')} style={{
                "width": "100%",
                "display": "flex",
                "alignItems": "center",
                "justifyContent": "center",
                "height": "28px",
                "marginTop": "4px",
                "borderRadius": "7px",
                "cursor": "pointer",
                "color": "var(--text-tertiary)",
                "border": "1px dashed var(--border-strong)",
                "fontSize": "12px",
                "background": values.v?.apiAddBg
              } as CSSProperties}>
                {"＋"}
              </button>
            </div>
            <div style={{
              "minWidth": "0",
              "overflowY": "auto",
              "overflowX": "hidden",
              "display": "flex",
              "flexDirection": "column",
              "gap": "14px",
              "paddingRight": "2px"
            } as CSSProperties}>
              <div style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "12px"
              } as CSSProperties}>
                <span style={{
                  "flex": "none",
                  "width": "64px",
                  "fontSize": "12px",
                  "color": "var(--text-tertiary)"
                } as CSSProperties}>
                  {uiText("供应商")}
                </span>
                {!values.v?.apiIsFresh && <>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "12.5px",
                    "color": "var(--text-primary)"
                  } as CSSProperties}>
                    {values.v?.apiName}
                  </span>
                </>}
                {Boolean(values.v?.apiIsFresh) && <>
                  <div style={{
                    "flex": "1",
                    "minWidth": "0",
                    "position": "relative"
                  } as CSSProperties}>
                    <button type="button" aria-haspopup="menu" aria-expanded={Boolean(values.v?.apiVendor?.open)} onClick={values.v?.apiVendor?.toggle} className={["hbs-configuration-174"].filter(Boolean).join(' ')} style={{
                      "width": "100%",
                      "height": "30px",
                      "borderRadius": "7px",
                      "background": "var(--surface-2)",
                      "border": "1px solid var(--border-subtle)",
                      "display": "flex",
                      "alignItems": "center",
                      "gap": "6px",
                      "padding": "0 10px",
                      "cursor": "pointer"
                    } as CSSProperties}>
                      <span style={{
                        "flex": "1",
                        "minWidth": "0",
                        "textAlign": "left",
                        "fontSize": "12px",
                        "color": "var(--text-primary)",
                        "overflow": "hidden",
                        "textOverflow": "ellipsis",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {values.v?.apiVendor?.label}
                      </span>
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{
                        "flex": "none"
                      } as CSSProperties}>
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                    </button>
                    {Boolean(values.v?.apiVendor?.open) && <>
                      <AnchoredPopup role="menu" style={{
                        "position": "absolute",
                        "left": "0",
                        "right": "0",
                        "top": "calc(100% + 4px)",
                        "background": "var(--surface-elevated)",
                        "border": "1px solid var(--border-subtle)",
                        "borderRadius": "9px",
                        "boxShadow": "var(--shadow-pop)",
                        "padding": "4px",
                        "zIndex": "200"
                      } as CSSProperties}>
                        {(values.v?.apiVendor?.opts ?? []).map((vo, index93) => <Fragment key={index93}>
                          <button type="button" role="menuitemradio" aria-checked={Boolean(vo?.active)} onClick={vo?.click} className={["hbs-configuration-151"].filter(Boolean).join(' ')} style={{
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "6px",
                            "width": "100%",
                            "height": "26px",
                            "padding": "0 8px",
                            "borderRadius": "6px",
                            "cursor": "pointer",
                            "fontSize": "11.5px",
                            "color": "var(--text-primary)",
                            "background": vo?.bg
                          } as CSSProperties}>
                            <span style={{
                              "flex": "1",
                              "minWidth": "0",
                              "textAlign": "left",
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              {vo?.name}
                            </span>
                            {Boolean(vo?.active) && <>
                              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{
                                "flex": "none"
                              } as CSSProperties}>
                                <path d="M20 6 9 17l-5-5" />
                              </svg>
                            </>}
                          </button>
                        </Fragment>)}
                      </AnchoredPopup>
                    </>}
                  </div>
                </>}
              </div>
              {Boolean(values.v?.apiAddIsCustom) && <>
                <div style={{
                  "fontSize": "11.5px",
                  "lineHeight": "1.6",
                  "color": "var(--text-tertiary)",
                  "padding": "0 0 0 76px",
                  "textWrap": "pretty"
                } as CSSProperties}>
                  {uiText("自定义服务商按 OpenAI 兼容协议接入")}
                </div>
              </>}
              {Boolean(values.v?.apiIsFresh) && <>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "12px"
                } as CSSProperties}>
                  <span style={{
                    "flex": "none",
                    "width": "64px",
                    "fontSize": "12px",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    {uiText("名称")}
                  </span>
                  <input value={values.v?.apiNameVal as React.ComponentProps<"input">["value"]} onChange={values.v?.apiNameChange} placeholder={values.v?.apiNamePh as React.ComponentProps<"input">["placeholder"]} aria-label={uiText("名称")} className={["hbs-configuration-153"].filter(Boolean).join(' ')} style={{
                    "flex": "1",
                    "minWidth": "0",
                    "height": "30px",
                    "borderRadius": "7px",
                    "background": "var(--surface-2)",
                    "border": "1px solid var(--border-subtle)",
                    "outline": "none",
                    "padding": "0 10px",
                    "fontSize": "12px",
                    "color": "var(--text-primary)",
                    "fontFamily": "inherit"
                  } as CSSProperties} />
                </div>
              </>}
              <div style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "12px"
              } as CSSProperties}>
                <span style={{
                  "flex": "none",
                  "width": "64px",
                  "fontSize": "12px",
                  "color": "var(--text-tertiary)"
                } as CSSProperties}>
                  {uiText("端点 URL")}
                </span>
                <input value={values.v?.apiUrl as React.ComponentProps<"input">["value"]} onChange={values.v?.apiUrlChange} aria-label={uiText("端点 URL")} className={["hbs-configuration-153"].filter(Boolean).join(' ')} style={{
                  "flex": "1",
                  "minWidth": "0",
                  "height": "30px",
                  "borderRadius": "7px",
                  "background": "var(--surface-2)",
                  "border": "1px solid var(--border-subtle)",
                  "outline": "none",
                  "padding": "0 10px",
                  "fontSize": "12px",
                  "color": "var(--text-primary)",
                  "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                } as CSSProperties} />
              </div>
              <div>
                <div style={{
                  "display": "flex",
                  "alignItems": "baseline",
                  "gap": "10px",
                  "padding": "0 2px 5px"
                } as CSSProperties}>
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "fontSize": "11px",
                    "fontWeight": "500",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    {uiText("API 密钥")}
                  </span>
                  <button type="button" onClick={values.v?.apiAddKey} className={["hbs-configuration-154"].filter(Boolean).join(' ')} style={{
                    "flex": "none",
                    "fontSize": "11.5px",
                    "color": "var(--accent)",
                    "cursor": "pointer",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {uiText("＋ 添加密钥")}
                  </button>
                </div>
                {(values.v?.apiKeys ?? []).map((ak, index93) => <Fragment key={index93}>
                  <div className={["hbs-block"].filter(Boolean).join(' ')} style={{
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "9px",
                    "minHeight": "36px",
                    "padding": "5px 8px",
                    "borderRadius": "8px",
                    "background": ak?.bg
                  } as CSSProperties}>
                    <span style={{
                      "flex": "none",
                      "width": "6px",
                      "height": "6px",
                      "borderRadius": "50%",
                      "background": ak?.dot
                    } as CSSProperties} />
                    <button type="button" onClick={ak?.pick} style={{
                      "flex": "1",
                      "minWidth": "0",
                      "display": "flex",
                      "alignItems": "baseline",
                      "gap": "9px",
                      "cursor": "pointer",
                      "textAlign": "left"
                    } as CSSProperties}>
                      <span style={{
                        "flex": "none",
                        "fontSize": "12px",
                        "color": "var(--text-primary)"
                      } as CSSProperties}>
                        {ak?.name}
                      </span>
                      <span style={{
                        "flex": "1",
                        "minWidth": "0",
                        "fontSize": "11.5px",
                        "color": "var(--text-tertiary)",
                        "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                        "overflow": "hidden",
                        "textOverflow": "ellipsis",
                        "whiteSpace": "nowrap"
                      } as CSSProperties}>
                        {ak?.val}
                      </span>
                    </button>
                    {Boolean(ak?.cur) && <>
                      <span style={{
                        "flex": "none",
                        "height": "17px",
                        "padding": "0 6px",
                        "borderRadius": "5px",
                        "fontSize": "10px",
                        "lineHeight": "17px",
                        "background": "var(--accent-soft)",
                        "color": "var(--accent)"
                      } as CSSProperties}>
                        {uiText("当前")}
                      </span>
                    </>}
                    <button type="button" onClick={ak?.setCur} aria-label={uiText("设为当前密钥")} data-hbs-tooltip={uiText("设为当前密钥")} className={["hbs-configuration-155"].filter(Boolean).join(' ')} style={{
                      "flex": "none",
                      "width": "22px",
                      "height": "22px",
                      "borderRadius": "6px",
                      "display": "flex",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "cursor": "pointer",
                      "color": "var(--text-tertiary)"
                    } as CSSProperties}>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    </button>
                    <button type="button" onClick={ak?.copy} aria-label={uiText("复制")} data-hbs-tooltip={uiText("复制")} className={["hbs-configuration-156"].filter(Boolean).join(' ')} style={{
                      "flex": "none",
                      "width": "22px",
                      "height": "22px",
                      "borderRadius": "6px",
                      "display": "flex",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "cursor": "pointer",
                      "color": "var(--text-tertiary)"
                    } as CSSProperties}>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="9" y="9" width="12" height="12" rx="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                      </svg>
                    </button>
                    <button type="button" onClick={ak?.del} aria-label={uiText("删除密钥")} data-hbs-tooltip={uiText("删除密钥")} className={["hbs-configuration-157"].filter(Boolean).join(' ')} style={{
                      "flex": "none",
                      "width": "22px",
                      "height": "22px",
                      "borderRadius": "6px",
                      "display": "flex",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "cursor": "pointer",
                      "color": "var(--text-tertiary)"
                    } as CSSProperties}>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3 6h18" />
                        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                      </svg>
                    </button>
                  </div>
                </Fragment>)}
                {Boolean(values.v?.apiKeysEmpty) && <>
                  <div style={{
                    "fontSize": "11.5px",
                    "color": "var(--text-faint)",
                    "padding": "7px 2px"
                  } as CSSProperties}>
                    {values.v?.apiKeysEmptyText ?? uiText("该渠道无需密钥")}
                  </div>
                </>}
              </div>
              <div style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "12px"
              } as CSSProperties}>
                <span style={{
                  "flex": "none",
                  "width": "64px",
                  "fontSize": "12px",
                  "color": "var(--text-tertiary)"
                } as CSSProperties}>
                  {uiText("密钥名称")}
                </span>
                <input value={values.v?.apiKeyName as React.ComponentProps<"input">["value"]} onChange={values.v?.apiKeyNameChange} aria-label={uiText("密钥名称")} className={["hbs-configuration-158"].filter(Boolean).join(' ')} style={{
                  "flex": "1",
                  "minWidth": "0",
                  "height": "30px",
                  "borderRadius": "7px",
                  "background": "var(--surface-2)",
                  "border": "1px solid var(--border-subtle)",
                  "outline": "none",
                  "padding": "0 10px",
                  "fontSize": "12px",
                  "color": "var(--text-primary)",
                  "fontFamily": "inherit"
                } as CSSProperties} />
              </div>
              <div style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "12px"
              } as CSSProperties}>
                <span style={{
                  "flex": "none",
                  "width": "64px",
                  "fontSize": "12px",
                  "color": "var(--text-tertiary)"
                } as CSSProperties}>
                  {uiText("密钥内容")}
                </span>
                <div style={{
                  "flex": "1",
                  "minWidth": "0",
                  "position": "relative",
                  "display": "flex",
                  "alignItems": "center"
                } as CSSProperties}>
                  <input type="password" value={values.v?.apiKeyVal as React.ComponentProps<"input">["value"]} onChange={values.v?.apiKeyValChange} placeholder="sk-…" aria-label={uiText("密钥内容")} className={["hbs-configuration-159"].filter(Boolean).join(' ')} style={{
                    "flex": "1",
                    "minWidth": "0",
                    "height": "30px",
                    "borderRadius": "7px",
                    "background": "var(--surface-2)",
                    "border": "1px solid var(--border-subtle)",
                    "outline": "none",
                    "padding": "0 34px 0 10px",
                    "fontSize": "12px",
                    "color": "var(--text-primary)",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace"
                  } as CSSProperties} />
                  <button type="button" onClick={values.v?.apiEye} aria-label={uiText("显示密钥")} data-hbs-tooltip={uiText("显示密钥")} className={["hbs-configuration-160"].filter(Boolean).join(' ')} style={{
                    "position": "absolute",
                    "right": "5px",
                    "width": "22px",
                    "height": "22px",
                    "borderRadius": "6px",
                    "display": "flex",
                    "alignItems": "center",
                    "justifyContent": "center",
                    "cursor": "pointer",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  </button>
                </div>
              </div>
              <div style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "8px"
              } as CSSProperties}>
                <span style={{
                  "flex": "1",
                  "minWidth": "0",
                  "fontSize": "11.5px",
                  "color": values.v?.apiStateColor
                } as CSSProperties}>
                  {"● " + (values.v?.apiState ?? '')}
                </span>
                {Boolean(values.v?.apiCanRemove) && <>
                  <button type="button" onClick={values.v?.apiRemove} className={["hbs-configuration-161"].filter(Boolean).join(' ')} style={{
                    "flex": "none",
                    "height": "28px",
                    "padding": "0 12px",
                    "borderRadius": "7px",
                    "display": "flex",
                    "alignItems": "center",
                    "cursor": "pointer",
                    "fontSize": "12px",
                    "color": "var(--danger)",
                    "border": "1px solid var(--border-strong)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {uiText("移除服务商")}
                  </button>
                </>}
                <button type="button" onClick={values.v?.apiTest} className={["hbs-configuration-162"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "height": "28px",
                  "padding": "0 12px",
                  "borderRadius": "7px",
                  "display": "flex",
                  "alignItems": "center",
                  "cursor": "pointer",
                  "fontSize": "12px",
                  "color": "var(--text-secondary)",
                  "border": "1px solid var(--border-strong)"
                } as CSSProperties}>
                  {uiText("测试")}
                </button>
                <button type="button" onClick={values.v?.apiSave} className={["hbs-configuration-163"].filter(Boolean).join(' ')} style={{
                  "flex": "none",
                  "height": "28px",
                  "padding": "0 12px",
                  "borderRadius": "7px",
                  "display": "flex",
                  "alignItems": "center",
                  "cursor": "pointer",
                  "fontSize": "12px",
                  "fontWeight": "500",
                  "background": "var(--accent)",
                  "color": "var(--accent-contrast)"
                } as CSSProperties}>
                  {uiText("保存")}
                </button>
              </div>
              <div>
                <div style={{
                  "fontSize": "11px",
                  "fontWeight": "500",
                  "color": "var(--text-tertiary)",
                  "padding": "0 2px 5px"
                } as CSSProperties}>
                  {uiText("可用模型")}
                </div>
                {values.v?.apiModelSelector ?? <>
                {Boolean(values.v?.apiModelsNone) && <>
                  <div style={{
                    "fontSize": "11.5px",
                    "lineHeight": "1.65",
                    "color": "var(--text-faint)",
                    "padding": "0 2px",
                    "textWrap": "pretty"
                  } as CSSProperties}>
                    {values.v?.apiModelsEmpty}
                  </div>
                </>}
                {(values.v?.apiModels ?? []).map((mg, index94) => <Fragment key={index94}>
                  <div style={{
                    "paddingBottom": "3px"
                  } as CSSProperties}>
                    <div style={{
                      "display": "flex",
                      "alignItems": "baseline",
                      "gap": "8px",
                      "padding": "5px 2px 3px"
                    } as CSSProperties}>
                      <span style={{
                        "flex": "none",
                        "fontSize": "11px",
                        "color": "var(--text-faint)"
                      } as CSSProperties}>
                        {mg?.kind}
                      </span>
                      <div style={{
                        "flex": "1",
                        "minWidth": "0",
                        "height": "1px",
                        "background": "var(--border-subtle)"
                      } as CSSProperties} />
                    </div>
                    {(mg?.rows ?? []).map((mr, index95) => <Fragment key={index95}>
                      <div aria-disabled={mr?.dis as React.AriaAttributes["aria-disabled"]} style={{
                        "position": "relative",
                        "display": "flex",
                        "alignItems": "center",
                        "gap": "9px",
                        "minHeight": "28px",
                        "padding": "0 2px"
                      } as CSSProperties}>
                        {Boolean(mr?.live) && <>
                          <span role="checkbox" aria-checked={mr?.on as React.AriaAttributes["aria-checked"]} onClick={mr?.click} style={{
                            "flex": "none",
                            "width": "14px",
                            "height": "14px",
                            "borderRadius": "4px",
                            "border": "1px solid " + (mr?.cBd ?? ''),
                            "background": mr?.cBg,
                            "display": "flex",
                            "alignItems": "center",
                            "justifyContent": "center",
                            "cursor": "pointer"
                          } as CSSProperties}>
                            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="var(--accent-contrast)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                          </span>
                        </>}
                        {Boolean(mr?.tail) && <>
                          <span style={{
                            "flex": "none",
                            "width": "14px"
                          } as CSSProperties} />
                        </>}
                        <span onClick={mr?.live ? mr?.click : undefined} style={{
                          "flex": "1",
                          "minWidth": "0",
                          "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                          "fontSize": "12px",
                          "color": "var(--text-primary)",
                          "cursor": mr?.live ? "pointer" : undefined,
                          "overflow": "hidden",
                          "textOverflow": "ellipsis",
                          "whiteSpace": "nowrap"
                        } as CSSProperties}>
                          {mr?.id}
                        </span>
                        {Boolean(mr?.sees) && <>
                          <span style={{
                            "flex": "none",
                            "fontSize": "11px",
                            "color": "var(--text-faint)"
                          } as CSSProperties}>
                            {uiText("看图")}
                          </span>
                        </>}
                        {Boolean(mr?.tail) && <>
                          <span style={{
                            "flex": "none",
                            "fontSize": "11px",
                            "color": "var(--text-faint)"
                          } as CSSProperties}>
                            {mr?.tail}
                          </span>
                        </>}
                        {Boolean(mr?.live) && <>
                          <button type="button" aria-expanded={mr?.kindOpen as React.AriaAttributes["aria-expanded"]} onClick={mr?.kindToggle} className={["hbs-configuration-164"].filter(Boolean).join(' ')} style={{
                            "flex": "none",
                            "height": "22px",
                            "padding": "0 6px 0 8px",
                            "borderRadius": "6px",
                            "display": "flex",
                            "alignItems": "center",
                            "gap": "4px",
                            "cursor": "pointer",
                            "fontSize": "11px",
                            "color": "var(--text-secondary)",
                            "border": "1px solid var(--border-subtle)"
                          } as CSSProperties}>
                            <span style={{
                              "whiteSpace": "nowrap"
                            } as CSSProperties}>
                              {mr?.kindLabel}
                            </span>
                            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{
                              "flex": "none"
                            } as CSSProperties}>
                              <path d="m6 9 6 6 6-6" />
                            </svg>
                          </button>
                        </>}
                        {Boolean(mr?.kindOpen) && <>
                          <div role="menu" style={{
                            "position": "fixed",
                            "right": mr?.posR,
                            "top": mr?.posT,
                            "width": "132px",
                            "background": "var(--surface-elevated)",
                            "border": "1px solid var(--border-subtle)",
                            "borderRadius": "9px",
                            "boxShadow": "var(--shadow-pop)",
                            "padding": "4px",
                            "zIndex": "200"
                          } as CSSProperties}>
                            {(mr?.kindOptions ?? []).map((mk, index96) => <Fragment key={index96}>
                              <button type="button" onClick={mk?.click} className={["hbs-configuration-165"].filter(Boolean).join(' ')} style={{
                                "display": "flex",
                                "alignItems": "center",
                                "gap": "6px",
                                "width": "100%",
                                "height": "26px",
                                "padding": "0 8px",
                                "borderRadius": "6px",
                                "cursor": "pointer",
                                "fontSize": "11.5px",
                                "color": "var(--text-primary)",
                                "background": mk?.bg
                              } as CSSProperties}>
                                <span style={{
                                  "flex": "1",
                                  "minWidth": "0",
                                  "textAlign": "left",
                                  "whiteSpace": "nowrap"
                                } as CSSProperties}>
                                  {mk?.name}
                                </span>
                                {Boolean(mk?.active) && <>
                                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{
                                    "flex": "none"
                                  } as CSSProperties}>
                                    <path d="M20 6 9 17l-5-5" />
                                  </svg>
                                </>}
                              </button>
                            </Fragment>)}
                          </div>
                        </>}
                      </div>
                    </Fragment>)}
                  </div>
                </Fragment>)}
                </>}
                <div style={{
                  "fontSize": "11.5px",
                  "lineHeight": "1.65",
                  "color": "var(--text-tertiary)",
                  "padding": "6px 2px 0",
                  "textWrap": "pretty"
                } as CSSProperties}>
                  {uiText("只有勾选的模型会出现在模型选择器中。")}
                </div>
              </div>
            </div>
          </div>
        </div>
      </>}
      {Boolean(values.v?.cliOpen) && <>
        <div aria-hidden="true" onClick={values.v?.cliClose} style={{
          "position": "fixed",
          "inset": "0",
          "zIndex": "124",
          "background": "rgba(0,0,0,0.30)"
        } as CSSProperties} />
        <div ref={cliModal.rootRef} onKeyDownCapture={cliModal.onKeyDownCapture} onKeyDown={cliModal.onKeyDown} tabIndex={-1} aria-modal="true" data-hbs-modal="cli" data-screen-label="CLI 子智能体派遣" role="dialog" aria-label={uiText("CLI 子智能体派遣")} style={{
          "position": "fixed",
          "left": "50%",
          "top": "50%",
          "transform": "translate(-50%,-50%)",
          "width": "min(880px,92vw)",
          "maxHeight": "86vh",
          "display": "flex",
          "flexDirection": "column",
          "background": "var(--surface-elevated)",
          "borderRadius": "16px",
          "border": "1px solid var(--border-subtle)",
          "boxShadow": "var(--shadow-pop)",
          "zIndex": "125",
          "overflow": "hidden"
        } as CSSProperties}>
          <div style={{
            "flex": "none",
            "display": "flex",
            "alignItems": "center",
            "gap": "10px",
            "padding": "15px 18px 4px"
          } as CSSProperties}>
            <span style={{
              "flex": "1",
              "minWidth": "0",
              "fontSize": "13px",
              "fontWeight": "600",
              "color": "var(--text-primary)"
            } as CSSProperties}>
              {uiText("CLI 子智能体派遣")}
            </span>
            <button ref={cliModal.closeRef} type="button" aria-label={uiText("关闭")} data-hbs-tooltip={uiText("关闭")} onClick={values.v?.cliClose} className={["hbs-configuration-166"].filter(Boolean).join(' ')} style={{
              "flex": "none",
              "width": "26px",
              "height": "26px",
              "borderRadius": "7px",
              "display": "flex",
              "alignItems": "center",
              "justifyContent": "center",
              "cursor": "pointer",
              "color": "var(--text-tertiary)"
            } as CSSProperties}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          <div style={{
            "flex": "none",
            "fontSize": "11.5px",
            "lineHeight": "1.6",
            "color": "var(--text-tertiary)",
            "padding": "0 18px 12px",
            "textWrap": "pretty"
          } as CSSProperties}>
            {values.v?.cliSub}
          </div>
          <div style={{
            "flex": "1",
            "minHeight": "0",
            "display": "grid",
            "gridTemplateColumns": "172px minmax(0,1fr)",
            "gap": "18px",
            "padding": "0 18px 18px",
            "overflow": "hidden"
          } as CSSProperties}>
            <div style={{
              "minWidth": "0",
              "overflowY": "auto",
              "overflowX": "hidden"
            } as CSSProperties}>
              {(values.v?.cliList ?? []).map((cl, index97) => <Fragment key={index97}>
                <button type="button" role="radio" aria-checked={cl?.on as React.AriaAttributes["aria-checked"]} onClick={cl?.click} className={["hbs-configuration-167"].filter(Boolean).join(' ')} style={{
                  "width": "100%",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "8px",
                  "height": "36px",
                  "padding": "0 9px",
                  "marginBottom": "2px",
                  "borderRadius": "7px",
                  "cursor": "pointer",
                  "background": cl?.bg
                } as CSSProperties}>
                  <span style={{
                    "flex": "none",
                    "width": "6px",
                    "height": "6px",
                    "borderRadius": "50%",
                    "background": cl?.dot
                  } as CSSProperties} />
                  <span style={{
                    "flex": "1",
                    "minWidth": "0",
                    "textAlign": "left",
                    "fontSize": "12.5px",
                    "color": "var(--text-primary)",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {cl?.name}
                  </span>
                  <span style={{
                    "flex": "none",
                    "maxWidth": "64px",
                    "fontSize": "10.5px",
                    "color": "var(--text-faint)",
                    "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                    "overflow": "hidden",
                    "textOverflow": "ellipsis",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {cl?.sub}
                  </span>
                </button>
              </Fragment>)}
            </div>
            <div style={{
              "minWidth": "0",
              "overflowY": "auto",
              "overflowX": "hidden",
              "display": "flex",
              "flexDirection": "column",
              "gap": "13px",
              "paddingRight": "2px"
            } as CSSProperties}>
              <div>
                <div style={{
                  "fontSize": "13px",
                  "fontWeight": "500",
                  "color": "var(--text-primary)"
                } as CSSProperties}>
                  {values.v?.cliName}
                </div>
                <div style={{
                  "fontSize": "11.5px",
                  "color": "var(--text-tertiary)",
                  "paddingTop": "2px"
                } as CSSProperties}>
                  {values.v?.cliDesc}
                </div>
              </div>
              <div>
                {(values.v?.cliRows ?? []).map((cs, index98) => <Fragment key={index98}>
                  <div style={{
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "12px",
                    "padding": "5px 0"
                  } as CSSProperties}>
                    <span style={{
                      "flex": "none",
                      "width": "64px",
                      "fontSize": "12px",
                      "color": "var(--text-tertiary)"
                    } as CSSProperties}>
                      {cs?.k}
                    </span>
                    <span style={{
                      "flex": "1",
                      "minWidth": "0",
                      "fontSize": "12px",
                      "color": cs?.c
                    } as CSSProperties}>
                      {cs?.v}
                    </span>
                    <span style={{
                      "flex": "none",
                      "maxWidth": "96px",
                      "fontSize": "11.5px",
                      "color": "var(--text-faint)",
                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      "overflow": "hidden",
                      "textOverflow": "ellipsis",
                      "whiteSpace": "nowrap"
                    } as CSSProperties}>
                      {cs?.tail}
                    </span>
                  </div>
                </Fragment>)}
              </div>
              <div>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "8px",
                  "flexWrap": "wrap",
                  "padding": "0 2px 4px"
                } as CSSProperties}>
                  <span style={{
                    "flex": "1",
                    "minWidth": "130px",
                    "fontSize": "11px",
                    "fontWeight": "500",
                    "color": "var(--text-tertiary)"
                  } as CSSProperties}>
                    {uiText("选择器显示的模型")}
                  </span>
                  <button type="button" onClick={values.v?.cliShowAll} className={["hbs-configuration-168"].filter(Boolean).join(' ')} style={{
                    "flex": "none",
                    "height": "23px",
                    "padding": "0 8px",
                    "borderRadius": "6px",
                    "display": "flex",
                    "alignItems": "center",
                    "cursor": "pointer",
                    "fontSize": "11px",
                    "color": "var(--text-secondary)",
                    "border": "1px solid var(--border-strong)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {uiText("全部显示")}
                  </button>
                  <button type="button" onClick={values.v?.cliKeepCur} className={["hbs-configuration-169"].filter(Boolean).join(' ')} style={{
                    "flex": "none",
                    "height": "23px",
                    "padding": "0 8px",
                    "borderRadius": "6px",
                    "display": "flex",
                    "alignItems": "center",
                    "cursor": "pointer",
                    "fontSize": "11px",
                    "color": "var(--text-secondary)",
                    "border": "1px solid var(--border-strong)",
                    "whiteSpace": "nowrap"
                  } as CSSProperties}>
                    {uiText("仅留当前")}
                  </button>
                </div>
                <div style={{
                  "fontSize": "11.5px",
                  "color": "var(--text-faint)",
                  "padding": "0 2px 7px"
                } as CSSProperties}>
                  {values.v?.cliWlNote}
                </div>
                <div style={{
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "7px",
                  "flexWrap": "wrap",
                  "padding": "0 2px 8px"
                } as CSSProperties}>
                  <span style={{
                    "height": "20px",
                    "padding": "0 8px",
                    "borderRadius": "6px",
                    "fontSize": "11px",
                    "lineHeight": "20px",
                    "background": "var(--surface-2)",
                    "color": "var(--text-secondary)"
                  } as CSSProperties}>
                    {values.v?.cliWlCount}
                  </span>
                  <span style={{
                    "height": "20px",
                    "padding": "0 8px",
                    "borderRadius": "6px",
                    "fontSize": "11px",
                    "lineHeight": "20px",
                    "background": "var(--surface-2)",
                    "color": "var(--text-secondary)"
                  } as CSSProperties}>
                    {values.v?.cliWlOnCount}
                  </span>
                  <SearchField type="text" shellClassName="hbs-config-search hbs-config-cli-search" value={String(values.v?.cliQ ?? "")} onValueChange={value => values.v?.cliQInput?.(value)} placeholder={uiText("搜索名称 / ID / 模型家族")} aria-label={uiText("搜索模型")} />
                </div>
                {(values.v?.cliModels ?? []).map((cm, index99) => <Fragment key={index99}>
                  <button type="button" role="checkbox" aria-checked={cm?.on as React.AriaAttributes["aria-checked"]} onClick={cm?.click} style={{
                    "width": "100%",
                    "display": "flex",
                    "alignItems": "center",
                    "gap": "10px",
                    "height": "34px",
                    "padding": "0 4px",
                    "borderBottom": "1px solid var(--border-subtle)",
                    "cursor": "pointer",
                    "textAlign": "left"
                  } as CSSProperties}>
                    <span style={{
                      "flex": "none",
                      "width": "15px",
                      "height": "15px",
                      "borderRadius": "4px",
                      "display": "flex",
                      "alignItems": "center",
                      "justifyContent": "center",
                      "background": cm?.cBg,
                      "border": "1.5px solid " + (cm?.cBd ?? '')
                    } as CSSProperties}>
                      {Boolean(cm?.on) && <>
                        <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="var(--accent-contrast)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M20 6 9 17l-5-5" />
                        </svg>
                      </>}
                    </span>
                    <span style={{
                      "flex": "none",
                      "width": "72px",
                      "fontSize": "11.5px",
                      "color": "var(--text-tertiary)"
                    } as CSSProperties}>
                      {cm?.vendor}
                    </span>
                    <span style={{
                      "flex": "1",
                      "minWidth": "0",
                      "fontSize": "12px",
                      "color": "var(--text-primary)",
                      "overflow": "hidden",
                      "textOverflow": "ellipsis",
                      "whiteSpace": "nowrap"
                    } as CSSProperties}>
                      {cm?.name}
                    </span>
                    <span style={{
                      "flex": "none",
                      "maxWidth": "96px",
                      "fontSize": "11.5px",
                      "color": "var(--text-faint)",
                      "fontFamily": "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      "overflow": "hidden",
                      "textOverflow": "ellipsis",
                      "whiteSpace": "nowrap"
                    } as CSSProperties}>
                      {cm?.id}
                    </span>
                  </button>
                </Fragment>)}
                {Boolean(values.v?.cliModelsEmpty) && <>
                  <div style={{
                    "fontSize": "11.5px",
                    "color": "var(--text-faint)",
                    "padding": "10px 2px"
                  } as CSSProperties}>
                    {values.v?.cliModelsEmptyText}
                  </div>
                </>}
                <div style={{
                  "display": "flex",
                  "justifyContent": "flex-end",
                  "paddingTop": "9px"
                } as CSSProperties}>
                  <button type="button" onClick={values.v?.cliSaveWl} className={["hbs-configuration-171"].filter(Boolean).join(' ')} style={{
                    "height": "28px",
                    "padding": "0 12px",
                    "borderRadius": "7px",
                    "display": "flex",
                    "alignItems": "center",
                    "cursor": "pointer",
                    "fontSize": "12px",
                    "fontWeight": "500",
                    "background": "var(--accent)",
                    "color": "var(--accent-contrast)"
                  } as CSSProperties}>
                    {uiText("保存显示模型")}
                  </button>
                </div>
              </div>
              <div style={{
                "display": "flex",
                "alignItems": "center",
                "gap": "8px",
                "borderTop": "1px solid var(--border-subtle)",
                "paddingTop": "11px"
              } as CSSProperties}>
                <button type="button" onClick={values.v?.cliLogin} className={["hbs-configuration-172"].filter(Boolean).join(' ')} style={{
                  "height": "28px",
                  "padding": "0 12px",
                  "borderRadius": "7px",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "7px",
                  "cursor": "pointer",
                  "fontSize": "12px",
                  "color": "var(--text-secondary)",
                  "border": "1px solid var(--border-strong)"
                } as CSSProperties}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
                    <path d="m10 17 5-5-5-5" />
                    <path d="M15 12H3" />
                  </svg>
                  <span>
                    {uiText("登录 / 重新认证")}
                  </span>
                </button>
                <button type="button" onClick={values.v?.cliRefresh} className={["hbs-configuration-173"].filter(Boolean).join(' ')} style={{
                  "height": "28px",
                  "padding": "0 12px",
                  "borderRadius": "7px",
                  "display": "flex",
                  "alignItems": "center",
                  "gap": "7px",
                  "cursor": "pointer",
                  "fontSize": "12px",
                  "color": "var(--text-secondary)",
                  "border": "1px solid var(--border-strong)"
                } as CSSProperties}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
                    <path d="M21 3v5h-5" />
                  </svg>
                  <span>
                    {uiText("刷新状态")}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </>}
    </div>
  </>;
}
