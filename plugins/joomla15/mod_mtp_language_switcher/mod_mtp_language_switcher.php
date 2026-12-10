<?php
defined('_JEXEC') or die('Restricted access');

require_once dirname(__FILE__) . '/helper.php';

$items = ModMtpLanguageSwitcherHelper::getItems($params);
if (empty($items)) {
    return;
}

$displayStyle = (string) $params->get('display_style', 'dropdown');
if (!in_array($displayStyle, array('dropdown', 'flags', 'flags_names', 'floating'), true)) {
    $displayStyle = 'dropdown';
}

$floatingPosition = (string) $params->get('floating_position', 'bottom-right');
if (!in_array($floatingPosition, array('bottom-right', 'bottom-left', 'top-right', 'top-left'), true)) {
    $floatingPosition = 'bottom-right';
}

$iconSize = (int) $params->get('icon_size', 24);
if (!in_array($iconSize, array(16, 24, 32), true)) {
    $iconSize = 24;
}

$showCode = (int) $params->get('show_code', 0) === 1;
$moduleclassSfx = htmlspecialchars((string) $params->get('moduleclass_sfx', ''), ENT_COMPAT, 'UTF-8');

$basePath = rtrim(JURI::base(true), '/');
$doc = JFactory::getDocument();
$doc->addStyleSheet($basePath . '/modules/mod_mtp_language_switcher/assets/css/switcher.css');
$doc->addScript($basePath . '/modules/mod_mtp_language_switcher/assets/js/switcher.js');

require JModuleHelper::getLayoutPath('mod_mtp_language_switcher', $params->get('layout', 'default'));
