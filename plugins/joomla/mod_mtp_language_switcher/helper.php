<?php
defined('_JEXEC') or die;

class ModMtpLanguageSwitcherHelper
{
    public static function getAllLanguages()
    {
        return array(
            'en'    => array('name' => 'English',          'hreflang' => 'en',      'icon' => 'en'),
            'zh'    => array('name' => '简体中文',          'hreflang' => 'zh-Hans', 'icon' => 'zh'),
            'zt'    => array('name' => '繁體中文',          'hreflang' => 'zh-Hant', 'icon' => 'zt'),
            'zh-cn' => array('name' => '简体中文(CN)',      'hreflang' => 'zh-CN',   'icon' => 'zh-cn'),
            'zh-tw' => array('name' => '繁體中文(TW)',      'hreflang' => 'zh-TW',   'icon' => 'zh-tw'),
            'ja'    => array('name' => '日本語',            'hreflang' => 'ja',      'icon' => 'ja'),
            'ko'    => array('name' => '한국어',            'hreflang' => 'ko',      'icon' => 'ko'),
            'th'    => array('name' => 'ไทย',              'hreflang' => 'th',      'icon' => 'th'),
            'vi'    => array('name' => 'Tiếng Việt',       'hreflang' => 'vi',      'icon' => 'vi'),
            'id'    => array('name' => 'Bahasa Indonesia', 'hreflang' => 'id',      'icon' => 'id'),
            'es'    => array('name' => 'Español',          'hreflang' => 'es',      'icon' => 'es'),
            'fr'    => array('name' => 'Français',         'hreflang' => 'fr',      'icon' => 'fr'),
            'de'    => array('name' => 'Deutsch',          'hreflang' => 'de',      'icon' => 'de'),
            'it'    => array('name' => 'Italiano',         'hreflang' => 'it',      'icon' => 'it'),
            'pt'    => array('name' => 'Português',        'hreflang' => 'pt',      'icon' => 'pt'),
            'ru'    => array('name' => 'Русский',          'hreflang' => 'ru',      'icon' => 'ru'),
            'tr'    => array('name' => 'Türkçe',           'hreflang' => 'tr',      'icon' => 'tr'),
            'pl'    => array('name' => 'Polski',           'hreflang' => 'pl',      'icon' => 'pl'),
            'nl'    => array('name' => 'Nederlands',       'hreflang' => 'nl',      'icon' => 'nl'),
            'sv'    => array('name' => 'Svenska',          'hreflang' => 'sv',      'icon' => 'sv'),
            'da'    => array('name' => 'Dansk',            'hreflang' => 'da',      'icon' => 'da'),
            'fi'    => array('name' => 'Suomi',            'hreflang' => 'fi',      'icon' => 'fi'),
            'cs'    => array('name' => 'čeština',          'hreflang' => 'cs',      'icon' => 'cs'),
            'ar'    => array('name' => 'العربية',          'hreflang' => 'ar',      'icon' => 'ar'),
            'iw'    => array('name' => 'עִבְרִית',          'hreflang' => 'he',      'icon' => 'iw'),
            'hi'    => array('name' => 'हिन्दी',            'hreflang' => 'hi',      'icon' => 'hi')
        );
    }

    public static function parseAliases($raw)
    {
        $aliases = array();
        $parts = preg_split('/[,，\r\n]+/', (string) $raw);
        if (!is_array($parts)) {
            return $aliases;
        }
        foreach ($parts as $item) {
            $item = trim($item);
            if ($item === '') {
                continue;
            }
            if (preg_match('/^([a-zA-Z0-9-]+)\s*(?:=|:|->)\s*([a-zA-Z0-9-]+)$/', $item, $m)) {
                $aliases[strtolower($m[1])] = strtolower($m[2]);
            }
        }
        return $aliases;
    }

    public static function getItems($params)
    {
        $allLangs = self::getAllLanguages();
        $serverHost = isset($_SERVER['HTTP_HOST']) ? strtolower(preg_replace('/:\d+$/', '', $_SERVER['HTTP_HOST'])) : 'example.com';

        $baseDomain = strtolower(trim((string) $params->get('base_domain', ''), " .\t\n\r\0\x0B"));
        if ($baseDomain === '') {
            $baseDomain = preg_replace('/^www\./i', '', $serverHost);
        }

        $primaryHost = strtolower(trim((string) $params->get('primary_host', '')));
        if ($primaryHost === '') {
            $primaryHost = 'www.' . $baseDomain;
        }

        $sourceLang = strtolower(trim((string) $params->get('source_lang', 'en')));
        if ($sourceLang === '') {
            $sourceLang = 'en';
        }

        $protocol = strtolower(trim((string) $params->get('protocol', 'https')));
        if ($protocol === 'auto' || $protocol === '') {
            $isHttps = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
                || (isset($_SERVER['HTTP_X_FORWARDED_PROTO']) && strtolower($_SERVER['HTTP_X_FORWARDED_PROTO']) === 'https');
            $protocol = $isHttps ? 'https' : 'http';
        }

        $aliases = self::parseAliases($params->get('subdomain_aliases', ''));
        $targetToAlias = array();
        foreach ($aliases as $aliasSub => $targetCode) {
            if (!isset($targetToAlias[$targetCode])) {
                $targetToAlias[$targetCode] = $aliasSub;
            }
        }

        $rawEnabled = $params->get('enabled_languages', array());
        if (is_string($rawEnabled)) {
            $rawEnabled = preg_split('/[,，\r\n]+/', $rawEnabled);
        }
        $enabled = array();
        if (is_array($rawEnabled)) {
            foreach ($rawEnabled as $c) {
                $c = strtolower(trim((string) $c));
                if ($c !== '') {
                    $enabled[] = $c;
                }
            }
        }
        if (empty($enabled)) {
            $enabled = array_keys($allLangs);
        }

        $orderedCodes = array($sourceLang);
        foreach ($enabled as $code) {
            if (!in_array($code, $orderedCodes, true)) {
                $orderedCodes[] = $code;
            }
        }

        $requestUri = isset($_SERVER['REQUEST_URI']) ? (string) $_SERVER['REQUEST_URI'] : '/';
        if ($requestUri === '' || $requestUri[0] !== '/') {
            $requestUri = '/' . ltrim($requestUri, '/');
        }

        $iconSize = (string) $params->get('icon_size', '24');
        if (!in_array($iconSize, array('16', '24', '32'), true)) {
            $iconSize = '24';
        }

        $basePath = '';
        if (class_exists('Joomla\\CMS\\Uri\\Uri')) {
            $basePath = rtrim(\Joomla\CMS\Uri\Uri::base(true), '/');
        } elseif (class_exists('JURI')) {
            $basePath = rtrim(JURI::base(true), '/');
        }
        $flagsBase = $basePath . '/modules/mod_mtp_language_switcher/assets/flags/' . $iconSize . '/';

        $items = array();
        foreach ($orderedCodes as $code) {
            $targetCode = isset($aliases[$code]) ? $aliases[$code] : $code;
            if (!isset($allLangs[$targetCode])) {
                continue;
            }
            $meta = $allLangs[$targetCode];
            $isSource = ($code === $sourceLang || $targetCode === $sourceLang);

            if ($isSource) {
                $host = $primaryHost;
                $subLabel = $sourceLang;
            } else {
                $subdomain = isset($aliases[$code])
                    ? $code
                    : (isset($targetToAlias[$code]) ? $targetToAlias[$code] : $code);
                $host = $subdomain . '.' . $baseDomain;
                $subLabel = $subdomain;
            }

            $items[] = array(
                'code'      => $subLabel,
                'name'      => $meta['name'],
                'hreflang'  => $meta['hreflang'],
                'host'      => $host,
                'protocol'  => $protocol,
                'url'       => $protocol . '://' . $host . $requestUri,
                'icon_url'  => $flagsBase . rawurlencode($meta['icon']) . '.png',
                'is_source' => $isSource
            );
        }

        return $items;
    }
}
