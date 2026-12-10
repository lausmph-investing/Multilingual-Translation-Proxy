<?php
/**
 * Plugin Name: Multilingual Translation Proxy Switcher
 * Description: Language switcher widget, shortcode ([mtp_language_switcher]), and floating button designed for Multilingual Translation Proxy subdomains, with bundled flag icons.
 * Version:     1.0.0
 * Author:      Multilingual Translation Proxy
 * License:     MIT
 * Requires at least: 5.0
 * Requires PHP: 7.4
 */

if (!defined('ABSPATH')) {
    exit;
}

define('MTP_LS_VERSION', '1.0.0');
define('MTP_LS_OPTION_KEY', 'mtp_language_switcher_options');
define('MTP_LS_PLUGIN_URL', plugin_dir_url(__FILE__));
define('MTP_LS_PLUGIN_DIR', plugin_dir_path(__FILE__));

/**
 * Default supported languages (matching server.js DEFAULT_LANGUAGES).
 */
function mtp_ls_get_all_languages() {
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
        'hi'    => array('name' => 'हिन्दी',            'hreflang' => 'hi',      'icon' => 'hi'),
    );
}

function mtp_ls_detect_default_hosts() {
    $host = wp_parse_url(home_url(), PHP_URL_HOST);
    $host = $host ? strtolower($host) : 'example.com';
    $base = preg_replace('/^www\./i', '', $host);
    return array(
        'primary_host' => $host,
        'base_domain'  => $base,
    );
}

function mtp_ls_get_options() {
    $detected = mtp_ls_detect_default_hosts();
    $defaults = array(
        'base_domain'       => $detected['base_domain'],
        'primary_host'      => $detected['primary_host'],
        'protocol'          => is_ssl() ? 'https' : 'auto',
        'source_lang'       => 'en',
        'enabled_languages' => array(),
        'subdomain_aliases' => '',
        'display_style'     => 'dropdown',
        'floating_enabled'  => 0,
        'floating_position' => 'bottom-right',
        'icon_size'         => '24',
        'show_code'         => 0,
    );
    $saved = get_option(MTP_LS_OPTION_KEY, array());
    if (!is_array($saved)) {
        $saved = array();
    }
    return wp_parse_args($saved, $defaults);
}

function mtp_ls_parse_aliases($raw) {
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

function mtp_ls_build_items($opts) {
    $all_langs = mtp_ls_get_all_languages();
    $base_domain = strtolower(trim((string) $opts['base_domain'], " .\t\n\r\0\x0B"));
    $primary_host = strtolower(trim((string) $opts['primary_host']));
    if ($primary_host === '' && $base_domain !== '') {
        $primary_host = 'www.' . $base_domain;
    }
    $source_lang = strtolower(trim((string) $opts['source_lang']));
    if ($source_lang === '') {
        $source_lang = 'en';
    }

    $protocol = strtolower(trim((string) $opts['protocol']));
    if ($protocol === 'auto' || $protocol === '') {
        $protocol = is_ssl() ? 'https' : 'http';
    }

    $aliases = mtp_ls_parse_aliases($opts['subdomain_aliases']);
    // Reverse map: standard target code -> alias subdomain (e.g. zh -> cn)
    $target_to_alias = array();
    foreach ($aliases as $alias_sub => $target_code) {
        if (!isset($target_to_alias[$target_code])) {
            $target_to_alias[$target_code] = $alias_sub;
        }
    }

    $enabled = isset($opts['enabled_languages']) && is_array($opts['enabled_languages']) && count($opts['enabled_languages']) > 0
        ? $opts['enabled_languages']
        : array_keys($all_langs);

    // Ensure source language is included first
    $ordered_codes = array($source_lang);
    foreach ($enabled as $code) {
        $c = strtolower(trim((string) $code));
        if ($c !== '' && !in_array($c, $ordered_codes, true)) {
            $ordered_codes[] = $c;
        }
    }

    $request_uri = isset($_SERVER['REQUEST_URI']) ? (string) $_SERVER['REQUEST_URI'] : '/';
    if ($request_uri === '' || $request_uri[0] !== '/') {
        $request_uri = '/' . ltrim($request_uri, '/');
    }

    $icon_size = in_array((string) $opts['icon_size'], array('16', '24', '32'), true) ? (string) $opts['icon_size'] : '24';
    $flags_base_url = wp_make_link_relative(MTP_LS_PLUGIN_URL . 'assets/flags/' . $icon_size . '/');

    $items = array();
    foreach ($ordered_codes as $code) {
        $target_code = isset($aliases[$code]) ? $aliases[$code] : $code;
        if (!isset($all_langs[$target_code])) {
            continue;
        }
        $meta = $all_langs[$target_code];
        $is_source = ($code === $source_lang || $target_code === $source_lang);

        if ($is_source) {
            $host = $primary_host;
            $sub_label = $source_lang;
        } else {
            $subdomain = isset($aliases[$code])
                ? $code
                : (isset($target_to_alias[$code]) ? $target_to_alias[$code] : $code);
            $host = $subdomain . '.' . $base_domain;
            $sub_label = $subdomain;
        }

        $items[] = array(
            'code'      => $sub_label,
            'name'      => $meta['name'],
            'hreflang'  => $meta['hreflang'],
            'host'      => $host,
            'protocol'  => $protocol,
            'url'       => $protocol . '://' . $host . $request_uri,
            'icon_url'  => $flags_base_url . rawurlencode($meta['icon']) . '.png',
            'is_source' => $is_source,
        );
    }

    return $items;
}

/**
 * Render the language switcher HTML.
 *
 * @param array $override Optional attribute overrides (style, size, position, show_code).
 * @return string
 */
function mtp_render_language_switcher($override = array()) {
    $opts = mtp_ls_get_options();
    if (!empty($override['style'])) {
        $opts['display_style'] = sanitize_key($override['style']);
    }
    if (!empty($override['size'])) {
        $opts['icon_size'] = sanitize_key($override['size']);
    }
    if (!empty($override['position'])) {
        $opts['floating_position'] = sanitize_key($override['position']);
    }
    if (isset($override['show_code'])) {
        $opts['show_code'] = (int) $override['show_code'];
    }

    $items = mtp_ls_build_items($opts);
    if (empty($items)) {
        return '';
    }

    wp_enqueue_style('mtp-language-switcher');
    wp_enqueue_script('mtp-language-switcher');

    $style = in_array($opts['display_style'], array('dropdown', 'flags', 'flags_names', 'floating'), true)
        ? $opts['display_style']
        : 'dropdown';
    $icon_size = in_array((string) $opts['icon_size'], array('16', '24', '32'), true) ? (int) $opts['icon_size'] : 24;
    $show_code = !empty($opts['show_code']);

    $classes = array('mtp-switcher', 'notranslate', 'mtp-style-' . $style);
    if ($style === 'floating') {
        $pos = in_array($opts['floating_position'], array('bottom-right', 'bottom-left', 'top-right', 'top-left'), true)
            ? $opts['floating_position']
            : 'bottom-right';
        $classes[] = 'mtp-floating';
        $classes[] = 'mtp-pos-' . $pos;
    }

    $first = $items[0];
    ob_start();
    ?>
    <div class="<?php echo esc_attr(implode(' ', $classes)); ?>" data-no-translate="1">
        <?php if ($style === 'dropdown' || $style === 'floating') : ?>
            <button type="button" class="mtp-dropdown-btn" aria-haspopup="true" aria-expanded="false">
                <img class="mtp-flag" src="<?php echo esc_attr($first['icon_url']); ?>" width="<?php echo (int) $icon_size; ?>" height="<?php echo (int) $icon_size; ?>" alt="<?php echo esc_attr($first['name']); ?>" />
                <span class="mtp-current-label"><?php echo esc_html($first['name']); ?></span>
                <span class="mtp-caret" aria-hidden="true"></span>
            </button>
            <ul class="mtp-dropdown-menu" role="menu">
                <?php foreach ($items as $item) : ?>
                    <li role="none">
                        <a role="menuitem"
                           href="<?php echo esc_url($item['url']); ?>"
                           hreflang="<?php echo esc_attr($item['hreflang']); ?>"
                           data-mtp-host="<?php echo esc_attr($item['host']); ?>"
                           data-mtp-proto="<?php echo esc_attr($item['protocol']); ?>"
                           data-mtp-name="<?php echo esc_attr($item['name']); ?>"
                           class="<?php echo $item['is_source'] ? 'mtp-active' : ''; ?>">
                            <img class="mtp-flag" src="<?php echo esc_attr($item['icon_url']); ?>" width="<?php echo (int) $icon_size; ?>" height="<?php echo (int) $icon_size; ?>" alt="<?php echo esc_attr($item['name']); ?>" />
                            <span><?php echo esc_html($item['name']); ?></span>
                            <?php if ($show_code) : ?>
                                <span class="mtp-code-tag"><?php echo esc_html($item['code']); ?></span>
                            <?php endif; ?>
                        </a>
                    </li>
                <?php endforeach; ?>
            </ul>
        <?php else : ?>
            <ul class="mtp-list">
                <?php foreach ($items as $item) : ?>
                    <li>
                        <a href="<?php echo esc_url($item['url']); ?>"
                           hreflang="<?php echo esc_attr($item['hreflang']); ?>"
                           title="<?php echo esc_attr($item['name']); ?>"
                           data-mtp-host="<?php echo esc_attr($item['host']); ?>"
                           data-mtp-proto="<?php echo esc_attr($item['protocol']); ?>"
                           data-mtp-name="<?php echo esc_attr($item['name']); ?>"
                           class="<?php echo $item['is_source'] ? 'mtp-active' : ''; ?>">
                            <img class="mtp-flag" src="<?php echo esc_attr($item['icon_url']); ?>" width="<?php echo (int) $icon_size; ?>" height="<?php echo (int) $icon_size; ?>" alt="<?php echo esc_attr($item['name']); ?>" />
                            <?php if ($style === 'flags_names') : ?>
                                <span><?php echo esc_html($item['name']); ?></span>
                            <?php endif; ?>
                        </a>
                    </li>
                <?php endforeach; ?>
            </ul>
        <?php endif; ?>
    </div>
    <?php
    return trim((string) ob_get_clean());
}

/**
 * Register frontend CSS/JS assets.
 */
add_action('wp_enqueue_scripts', function () {
    wp_register_style(
        'mtp-language-switcher',
        MTP_LS_PLUGIN_URL . 'assets/css/switcher.css',
        array(),
        MTP_LS_VERSION
    );
    wp_register_script(
        'mtp-language-switcher',
        MTP_LS_PLUGIN_URL . 'assets/js/switcher.js',
        array(),
        MTP_LS_VERSION,
        true
    );
});

/**
 * Shortcode: [mtp_language_switcher style="dropdown" size="24"]
 */
add_shortcode('mtp_language_switcher', function ($atts) {
    $atts = shortcode_atts(array(
        'style'     => '',
        'size'      => '',
        'position'  => '',
        'show_code' => null,
    ), $atts, 'mtp_language_switcher');
    return mtp_render_language_switcher($atts);
});

/**
 * Optional floating switcher in footer.
 */
add_action('wp_footer', function () {
    $opts = mtp_ls_get_options();
    if (!empty($opts['floating_enabled'])) {
        echo mtp_render_language_switcher(array(
            'style'    => 'floating',
            'position' => $opts['floating_position'],
        ));
    }
});

/**
 * Classic WordPress Widget.
 */
class MTP_Language_Switcher_Widget extends WP_Widget {
    public function __construct() {
        parent::__construct(
            'mtp_language_switcher_widget',
            'Translation Proxy Language Switcher',
            array('description' => 'Display subdomain language switcher with bundled flag icons.')
        );
    }

    public function widget($args, $instance) {
        echo $args['before_widget'];
        if (!empty($instance['title'])) {
            echo $args['before_title'] . apply_filters('widget_title', $instance['title']) . $args['after_title'];
        }
        $override = array();
        if (!empty($instance['style'])) {
            $override['style'] = $instance['style'];
        }
        echo mtp_render_language_switcher($override);
        echo $args['after_widget'];
    }

    public function form($instance) {
        $title = isset($instance['title']) ? $instance['title'] : '';
        $style = isset($instance['style']) ? $instance['style'] : '';
        ?>
        <p>
            <label for="<?php echo esc_attr($this->get_field_id('title')); ?>">Title:</label>
            <input class="widefat" id="<?php echo esc_attr($this->get_field_id('title')); ?>" name="<?php echo esc_attr($this->get_field_name('title')); ?>" type="text" value="<?php echo esc_attr($title); ?>" />
        </p>
        <p>
            <label for="<?php echo esc_attr($this->get_field_id('style')); ?>">Display Style (blank = use plugin default):</label>
            <select class="widefat" id="<?php echo esc_attr($this->get_field_id('style')); ?>" name="<?php echo esc_attr($this->get_field_name('style')); ?>">
                <option value="" <?php selected($style, ''); ?>>Plugin Default</option>
                <option value="dropdown" <?php selected($style, 'dropdown'); ?>>Dropdown</option>
                <option value="flags" <?php selected($style, 'flags'); ?>>Flags Only</option>
                <option value="flags_names" <?php selected($style, 'flags_names'); ?>>Flags + Names</option>
            </select>
        </p>
        <?php
    }

    public function update($new_instance, $old_instance) {
        return array(
            'title' => sanitize_text_field(isset($new_instance['title']) ? $new_instance['title'] : ''),
            'style' => sanitize_key(isset($new_instance['style']) ? $new_instance['style'] : ''),
        );
    }
}

add_action('widgets_init', function () {
    register_widget('MTP_Language_Switcher_Widget');
});

/**
 * Admin Settings Page.
 */
add_action('admin_menu', function () {
    add_options_page(
        'Translation Proxy Switcher',
        'Translation Switcher',
        'manage_options',
        'mtp-language-switcher',
        'mtp_ls_render_settings_page'
    );
});

add_action('admin_init', function () {
    register_setting(MTP_LS_OPTION_KEY, MTP_LS_OPTION_KEY, 'mtp_ls_sanitize_options');
});

function mtp_ls_sanitize_options($input) {
    $all_langs = mtp_ls_get_all_languages();
    $detected = mtp_ls_detect_default_hosts();

    $base_domain = strtolower(trim(sanitize_text_field(isset($input['base_domain']) ? $input['base_domain'] : $detected['base_domain']), " ."));
    $primary_host = strtolower(trim(sanitize_text_field(isset($input['primary_host']) ? $input['primary_host'] : $detected['primary_host'])));
    $protocol = isset($input['protocol']) && in_array($input['protocol'], array('https', 'http', 'auto'), true) ? $input['protocol'] : 'https';
    $source_lang = isset($input['source_lang']) && isset($all_langs[$input['source_lang']]) ? $input['source_lang'] : 'en';

    $enabled = array();
    if (!empty($input['enabled_languages']) && is_array($input['enabled_languages'])) {
        foreach ($input['enabled_languages'] as $code) {
            $c = strtolower(sanitize_key($code));
            if (isset($all_langs[$c])) {
                $enabled[] = $c;
            }
        }
    }

    $style = isset($input['display_style']) && in_array($input['display_style'], array('dropdown', 'flags', 'flags_names', 'floating'), true)
        ? $input['display_style']
        : 'dropdown';
    $pos = isset($input['floating_position']) && in_array($input['floating_position'], array('bottom-right', 'bottom-left', 'top-right', 'top-left'), true)
        ? $input['floating_position']
        : 'bottom-right';
    $size = isset($input['icon_size']) && in_array((string) $input['icon_size'], array('16', '24', '32'), true)
        ? (string) $input['icon_size']
        : '24';

    return array(
        'base_domain'       => $base_domain,
        'primary_host'      => $primary_host,
        'protocol'          => $protocol,
        'source_lang'       => $source_lang,
        'enabled_languages' => $enabled,
        'subdomain_aliases' => sanitize_text_field(isset($input['subdomain_aliases']) ? $input['subdomain_aliases'] : ''),
        'display_style'     => $style,
        'floating_enabled'  => !empty($input['floating_enabled']) ? 1 : 0,
        'floating_position' => $pos,
        'icon_size'         => $size,
        'show_code'         => !empty($input['show_code']) ? 1 : 0,
    );
}

function mtp_ls_render_settings_page() {
    if (!current_user_can('manage_options')) {
        return;
    }
    $opts = mtp_ls_get_options();
    $all_langs = mtp_ls_get_all_languages();
    $flags_url = MTP_LS_PLUGIN_URL . 'assets/flags/24/';
    $enabled = is_array($opts['enabled_languages']) ? $opts['enabled_languages'] : array();
    ?>
    <div class="wrap">
        <h1>Multilingual Translation Proxy Switcher</h1>
        <p>Shortcode: <code>[mtp_language_switcher]</code> &nbsp;|&nbsp; Widget: <strong>Appearance → Widgets → Translation Proxy Language Switcher</strong></p>
        <style>
            .mtp-admin-lang-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr)); gap: 8px; max-width: 820px; padding: 10px; background: #fff; border: 1px solid #ccd0d4; border-radius: 6px; }
            .mtp-admin-lang-item { display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-radius: 4px; border: 1px solid #e2e4e7; cursor: pointer; }
            .mtp-admin-lang-item:hover { background: #f6f7f7; }
            .mtp-admin-lang-item img { width: 20px; height: 20px; object-fit: contain; }
        </style>
        <form method="post" action="options.php">
            <?php settings_fields(MTP_LS_OPTION_KEY); ?>
            <table class="form-table" role="presentation">
                <tr>
                    <th scope="row"><label for="mtp_base_domain">Base Domain (根域名)</label></th>
                    <td>
                        <input id="mtp_base_domain" name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[base_domain]" type="text" class="regular-text" value="<?php echo esc_attr($opts['base_domain']); ?>" placeholder="example.com" />
                        <p class="description">Subdomains will be generated as <code>zh.example.com</code>, <code>ja.example.com</code>, etc.</p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="mtp_primary_host">Primary Host (源站主域名)</label></th>
                    <td>
                        <input id="mtp_primary_host" name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[primary_host]" type="text" class="regular-text" value="<?php echo esc_attr($opts['primary_host']); ?>" placeholder="www.example.com" />
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="mtp_protocol">Protocol (协议)</label></th>
                    <td>
                        <select id="mtp_protocol" name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[protocol]">
                            <option value="https" <?php selected($opts['protocol'], 'https'); ?>>https</option>
                            <option value="http" <?php selected($opts['protocol'], 'http'); ?>>http</option>
                            <option value="auto" <?php selected($opts['protocol'], 'auto'); ?>>auto</option>
                        </select>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="mtp_source_lang">Source Language (源站语言)</label></th>
                    <td>
                        <select id="mtp_source_lang" name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[source_lang]">
                            <?php foreach ($all_langs as $code => $meta) : ?>
                                <option value="<?php echo esc_attr($code); ?>" <?php selected($opts['source_lang'], $code); ?>>
                                    <?php echo esc_html($code . ' - ' . $meta['name']); ?>
                                </option>
                            <?php endforeach; ?>
                        </select>
                    </td>
                </tr>
                <tr>
                    <th scope="row">Enabled Languages (启用语种)</th>
                    <td>
                        <div class="mtp-admin-lang-grid">
                            <?php foreach ($all_langs as $code => $meta) : ?>
                                <label class="mtp-admin-lang-item">
                                    <input type="checkbox"
                                           name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[enabled_languages][]"
                                           value="<?php echo esc_attr($code); ?>"
                                           <?php checked(in_array($code, $enabled, true)); ?> />
                                    <img src="<?php echo esc_url($flags_url . $meta['icon'] . '.png'); ?>" alt="" />
                                    <span><?php echo esc_html($meta['name']); ?></span>
                                    <code style="margin-left:auto;font-size:11px;"><?php echo esc_html($code); ?></code>
                                </label>
                            <?php endforeach; ?>
                        </div>
                        <p class="description">Leave all unchecked to display all languages.</p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="mtp_aliases">Subdomain Aliases (子域名别名)</label></th>
                    <td>
                        <input id="mtp_aliases" name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[subdomain_aliases]" type="text" class="regular-text" value="<?php echo esc_attr($opts['subdomain_aliases']); ?>" placeholder="cn=zh, tw=zt, jp=ja" />
                        <p class="description">Optional custom subdomain mapping matching your proxy's <code>subdomainAliases</code>, e.g. <code>cn=zh, tw=zt</code>.</p>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="mtp_style">Default Display Style (显示样式)</label></th>
                    <td>
                        <select id="mtp_style" name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[display_style]">
                            <option value="dropdown" <?php selected($opts['display_style'], 'dropdown'); ?>>Dropdown (下拉菜单)</option>
                            <option value="flags" <?php selected($opts['display_style'], 'flags'); ?>>Flags Only (仅国旗图标)</option>
                            <option value="flags_names" <?php selected($opts['display_style'], 'flags_names'); ?>>Flags + Names (国旗+名称)</option>
                        </select>
                    </td>
                </tr>
                <tr>
                    <th scope="row"><label for="mtp_icon_size">Flag Icon Size (图标尺寸)</label></th>
                    <td>
                        <select id="mtp_icon_size" name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[icon_size]">
                            <option value="16" <?php selected($opts['icon_size'], '16'); ?>>16px</option>
                            <option value="24" <?php selected($opts['icon_size'], '24'); ?>>24px</option>
                            <option value="32" <?php selected($opts['icon_size'], '32'); ?>>32px</option>
                        </select>
                    </td>
                </tr>
                <tr>
                    <th scope="row">Auto Floating Switcher (全局悬浮按钮)</th>
                    <td>
                        <label>
                            <input type="checkbox" name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[floating_enabled]" value="1" <?php checked(!empty($opts['floating_enabled'])); ?> />
                            Automatically show a floating language switcher on every page (no theme editing required)
                        </label>
                        <div style="margin-top:8px;">
                            Position:
                            <select name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[floating_position]">
                                <option value="bottom-right" <?php selected($opts['floating_position'], 'bottom-right'); ?>>Bottom Right (右下角)</option>
                                <option value="bottom-left" <?php selected($opts['floating_position'], 'bottom-left'); ?>>Bottom Left (左下角)</option>
                                <option value="top-right" <?php selected($opts['floating_position'], 'top-right'); ?>>Top Right (右上角)</option>
                                <option value="top-left" <?php selected($opts['floating_position'], 'top-left'); ?>>Top Left (左上角)</option>
                            </select>
                        </div>
                    </td>
                </tr>
                <tr>
                    <th scope="row">Show Language Code (显示语种代码)</th>
                    <td>
                        <label>
                            <input type="checkbox" name="<?php echo esc_attr(MTP_LS_OPTION_KEY); ?>[show_code]" value="1" <?php checked(!empty($opts['show_code'])); ?> />
                            Show language code tag (e.g. ZH, JA) in dropdown menu
                        </label>
                    </td>
                </tr>
            </table>
            <?php submit_button(); ?>
        </form>
    </div>
    <?php
}
