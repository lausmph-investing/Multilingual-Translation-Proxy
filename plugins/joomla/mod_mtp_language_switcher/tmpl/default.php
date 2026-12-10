<?php
defined('_JEXEC') or die;

$classes = array('mtp-switcher', 'notranslate', 'mtp-style-' . $displayStyle);
if ($displayStyle === 'floating') {
    $classes[] = 'mtp-floating';
    $classes[] = 'mtp-pos-' . $floatingPosition;
}
if ($moduleclassSfx !== '') {
    $classes[] = $moduleclassSfx;
}
$first = $items[0];
?>
<div class="<?php echo htmlspecialchars(implode(' ', $classes), ENT_COMPAT, 'UTF-8'); ?>" data-no-translate="1">
    <?php if ($displayStyle === 'dropdown' || $displayStyle === 'floating') : ?>
        <button type="button" class="mtp-dropdown-btn" aria-haspopup="true" aria-expanded="false">
            <img class="mtp-flag" src="<?php echo htmlspecialchars($first['icon_url'], ENT_COMPAT, 'UTF-8'); ?>" width="<?php echo (int) $iconSize; ?>" height="<?php echo (int) $iconSize; ?>" alt="<?php echo htmlspecialchars($first['name'], ENT_COMPAT, 'UTF-8'); ?>" />
            <span class="mtp-current-label"><?php echo htmlspecialchars($first['name'], ENT_COMPAT, 'UTF-8'); ?></span>
            <span class="mtp-caret" aria-hidden="true"></span>
        </button>
        <ul class="mtp-dropdown-menu" role="menu">
            <?php foreach ($items as $item) : ?>
                <li role="none">
                    <a role="menuitem"
                       href="<?php echo htmlspecialchars($item['url'], ENT_COMPAT, 'UTF-8'); ?>"
                       hreflang="<?php echo htmlspecialchars($item['hreflang'], ENT_COMPAT, 'UTF-8'); ?>"
                       data-mtp-host="<?php echo htmlspecialchars($item['host'], ENT_COMPAT, 'UTF-8'); ?>"
                       data-mtp-proto="<?php echo htmlspecialchars($item['protocol'], ENT_COMPAT, 'UTF-8'); ?>"
                       data-mtp-name="<?php echo htmlspecialchars($item['name'], ENT_COMPAT, 'UTF-8'); ?>"
                       class="<?php echo $item['is_source'] ? 'mtp-active' : ''; ?>">
                        <img class="mtp-flag" src="<?php echo htmlspecialchars($item['icon_url'], ENT_COMPAT, 'UTF-8'); ?>" width="<?php echo (int) $iconSize; ?>" height="<?php echo (int) $iconSize; ?>" alt="<?php echo htmlspecialchars($item['name'], ENT_COMPAT, 'UTF-8'); ?>" />
                        <span><?php echo htmlspecialchars($item['name'], ENT_COMPAT, 'UTF-8'); ?></span>
                        <?php if ($showCode) : ?>
                            <span class="mtp-code-tag"><?php echo htmlspecialchars($item['code'], ENT_COMPAT, 'UTF-8'); ?></span>
                        <?php endif; ?>
                    </a>
                </li>
            <?php endforeach; ?>
        </ul>
    <?php else : ?>
        <ul class="mtp-list">
            <?php foreach ($items as $item) : ?>
                <li>
                    <a href="<?php echo htmlspecialchars($item['url'], ENT_COMPAT, 'UTF-8'); ?>"
                       hreflang="<?php echo htmlspecialchars($item['hreflang'], ENT_COMPAT, 'UTF-8'); ?>"
                       title="<?php echo htmlspecialchars($item['name'], ENT_COMPAT, 'UTF-8'); ?>"
                       data-mtp-host="<?php echo htmlspecialchars($item['host'], ENT_COMPAT, 'UTF-8'); ?>"
                       data-mtp-proto="<?php echo htmlspecialchars($item['protocol'], ENT_COMPAT, 'UTF-8'); ?>"
                       data-mtp-name="<?php echo htmlspecialchars($item['name'], ENT_COMPAT, 'UTF-8'); ?>"
                       class="<?php echo $item['is_source'] ? 'mtp-active' : ''; ?>">
                        <img class="mtp-flag" src="<?php echo htmlspecialchars($item['icon_url'], ENT_COMPAT, 'UTF-8'); ?>" width="<?php echo (int) $iconSize; ?>" height="<?php echo (int) $iconSize; ?>" alt="<?php echo htmlspecialchars($item['name'], ENT_COMPAT, 'UTF-8'); ?>" />
                        <?php if ($displayStyle === 'flags_names') : ?>
                            <span><?php echo htmlspecialchars($item['name'], ENT_COMPAT, 'UTF-8'); ?></span>
                        <?php endif; ?>
                    </a>
                </li>
            <?php endforeach; ?>
        </ul>
    <?php endif; ?>
</div>
