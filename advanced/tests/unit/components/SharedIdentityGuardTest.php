<?php

namespace tests\unit\components;

use common\components\security\SharedIdentityGuard;
use common\models\LoginForm;
use PHPUnit\Framework\TestCase;
use Yii;
use yii\base\Action;
use yii\base\ActionEvent;
use yii\base\Controller;
use yii\web\ForbiddenHttpException;
use yii\web\IdentityInterface;
use yii\web\User;
use yii\web\UserEvent;

final class SharedIdentityGuardTest extends TestCase
{
    private string|false $oldPhase;
    private User $oldUser;
    private array $config;

    protected function setUp(): void
    {
        parent::setUp();
        $this->oldPhase = getenv('IDENTITY_SHARED_WRITE_PHASE');
        $this->oldUser = Yii::$app->user;
        $this->config = require dirname(__DIR__, 4) . '/files/backend/config/main.php';
        $user = new class(array_merge($this->config['components']['user'], [
            'enableSession' => false, 'enableAutoLogin' => false,
        ])) extends User {
            protected function regenerateCsrfToken() {} // Console fixtures do not issue browser cookies.
        };
        Yii::$app->set('user', $user);
    }

    protected function tearDown(): void
    {
        putenv($this->oldPhase === false ? 'IDENTITY_SHARED_WRITE_PHASE' : 'IDENTITY_SHARED_WRITE_PHASE=' . $this->oldPhase);
        Yii::$app->set('user', $this->oldUser);
        parent::tearDown();
    }

    private function allowed(string $route): bool
    {
        $split = strrpos($route, '/');
        $controller = new Controller(substr($route, 0, $split), Yii::$app);
        $action = new Action(substr($route, $split + 1), $controller);
        try {
            ($this->config['on beforeAction'])(new ActionEvent($action));
            return true;
        } catch (ForbiddenHttpException) {
            return false;
        }
    }

    public function testAccountAndAccessWritesAreDisabledOnlyByTheirOwnPhase(): void
    {
        $accounts = [
            'site/signup', 'entry/verify-email', 'site/request-password-reset', 'entry/reset-password',
            'home/add-invitation', 'info/create-invitation', 'admin/user/delete', 'admin/user/activate',
            'admin/user/signup', 'admin/user/change-password',
        ];
        $access = [
            'admin/assignment/assign', 'admin/assignment/revoke', 'admin/permission/assign',
            'admin/role/remove', 'admin/rule/update', 'admin/route/create',
        ];
        foreach (['', 'off', 'accounts', 'access'] as $phase) {
            putenv($phase ? 'IDENTITY_SHARED_WRITE_PHASE=' . $phase : 'IDENTITY_SHARED_WRITE_PHASE');
            foreach ($accounts as $route) {
                self::assertSame(in_array($phase, ['', 'off'], true), $this->allowed($route), $route);
            }
            foreach ($access as $route) {
                self::assertSame($phase !== 'access', $this->allowed($route), $route);
            }
            foreach (['site/login', 'entry/login', 'admin/user/view', 'admin/role/index', 'editor/index'] as $route) {
                self::assertTrue($this->allowed($route), $route);
            }
        }
    }

    public function testDisabledAccountsCannotStartOrReuseAdminSessions(): void
    {
        $identity = new GuardTestIdentity();
        $identity->status = 0;
        Yii::$app->user->setIdentity($identity);
        foreach (['off', 'accounts', 'access'] as $phase) {
            putenv('IDENTITY_SHARED_WRITE_PHASE=' . $phase);
            $event = new UserEvent(['identity' => $identity]);
            Yii::$app->user->trigger(User::EVENT_BEFORE_LOGIN, $event);
            self::assertSame($phase === 'off', $event->isValid);
            self::assertSame($phase === 'off', $this->allowed('editor/index'));
            self::assertTrue($this->allowed('site/logout'));
            self::assertTrue($this->allowed('site/error'));
        }
    }

    public function testAdminLoginRetainsSessionWithoutWritingProfile(): void
    {
        $identity = new GuardTestIdentity();
        $model = new class extends LoginForm {
            public GuardTestIdentity $fixture;
            protected function getUser() { return $this->fixture; }
        };
        $model->fixture = $identity;
        $model->username = 'fixture';
        $model->password = 'fixture';
        putenv('IDENTITY_SHARED_WRITE_PHASE=accounts');
        self::assertTrue($model->login());
        self::assertSame($identity, Yii::$app->user->identity);
        self::assertSame(0, $identity->saves);
        putenv('IDENTITY_SHARED_WRITE_PHASE=off');
        self::assertTrue($model->login());
        self::assertSame(1, $identity->saves);
    }
}

final class GuardTestIdentity implements IdentityInterface
{
    public int $status = 10;
    public int $saves = 0;
    public function validatePassword($password) { return true; }
    public function generateAccessToken() { return 'fixture'; }
    public function save() { ++$this->saves; }
    public static function findIdentity($id) { return null; }
    public static function findIdentityByAccessToken($token, $type = null) { return null; }
    public function getId() { return 7; }
    public function getAuthKey() { return null; }
    public function validateAuthKey($authKey) { return false; }
}
