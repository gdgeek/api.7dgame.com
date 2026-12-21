<?php

namespace common\components\security;

use Yii;
use yii\base\ActionEvent;
use yii\web\ForbiddenHttpException;
use yii\web\UserEvent;

/** Protect the retained PHP management site, including routes supplied by mdm. */
final class SharedIdentityGuard
{
    private static function phase(): string
    {
        return strtolower(trim((string) getenv('IDENTITY_SHARED_WRITE_PHASE')));
    }

    public static function enabled(): bool
    {
        return in_array(self::phase(), ['accounts', 'access'], true);
    }

    public static function beforeLogin(UserEvent $event): void
    {
        if (self::enabled() && (int) $event->identity->status !== 10) {
            $event->isValid = false;
        }
    }

    public static function beforeAction(ActionEvent $event): void
    {
        if (!self::enabled()) {
            return;
        }

        // Inspect Yii's resolved action so path and query-string routes agree.
        $controller = $event->action->controller->getUniqueId();
        $action = $event->action->id;
        if (($controller === 'home' && $action === 'add-invitation') ||
            ($controller === 'info' && $action === 'create-invitation')) {
            throw new ForbiddenHttpException('请通过用户管理创建邀请。');
        }
        if (in_array($controller, ['site', 'entry', 'admin/user'], true)) {
            if (in_array($action, ['logout', 'error'], true)) {
                return;
            }
            if (in_array($action, [
                'signup', 'request-password-reset', 'reset-password', 'verify-email',
                'resend-verification-email', 'change-password', 'delete', 'activate',
            ], true)) {
                throw new ForbiddenHttpException('请通过用户管理或账号设置修改账号。');
            }
        }
        if (self::phase() === 'access' &&
            in_array($controller, ['admin/assignment', 'admin/role', 'admin/permission', 'admin/rule', 'admin/route'], true) &&
            !in_array($action, ['index', 'view', 'get-users', 'refresh'], true)) {
            throw new ForbiddenHttpException('请通过用户管理修改权限。');
        }

        // A PHP session may predate account deactivation.
        $identity = Yii::$app->user->identity;
        if ($identity !== null && (int) $identity->status !== 10) {
            throw new ForbiddenHttpException('账号已停用。');
        }
    }
}
