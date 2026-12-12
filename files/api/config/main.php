<?php

use common\components\security\CorsOriginPolicy;
use api\modules\v1\services\LoginCodeReadiness;
use api\modules\v1\services\LoginCodeSettings;

$params = array_merge(
    require __DIR__ . '/../../common/config/params.php',
    require __DIR__ . '/../../common/config/params-local.php',
    require __DIR__ . '/params.php',
    require __DIR__ . '/params-local.php'
);
$loginCodeSettings = new LoginCodeSettings($params['loginCode'] ?? []);

return [
    'id' => 'restful',
    'basePath' => dirname(__DIR__),
    'controllerNamespace' => 'api\controllers',
    'bootstrap' => ['log'],
    'modules' => [
        'v1' => [
            'class' => 'api\modules\v1\Module',
        ],
    ],
    'as cors' => [
        'class' => \yii\filters\Cors::class,
        'cors' => CorsOriginPolicy::yiiConfiguration(),
    ],
    'components' => [
        'response' => [
            'class' => \yii\web\Response::class,
            'on beforeSend' => [CorsOriginPolicy::class, 'enforceResponseEvent'],
        ],
        'healthService' => [
            'class' => 'common\components\HealthService',
        ],
        'pluginAccessConfigClient' => [
            'class' => \api\modules\v1\services\PluginAccessConfigClient::class,
        ],
        'subtitleDb' => [
            'class' => \yii\db\Connection::class,
            'dsn' => 'mysql:host=' . getenv('MYSQL_HOST') . ';dbname=' . getenv('MYSQL_DB'),
            'username' => getenv('MYSQL_USERNAME'),
            'password' => getenv('MYSQL_PASSWORD'),
            'charset' => 'utf8mb4',
            'enableSlaves' => false,
        ],
        'loginCodeReadiness' => [
            'class' => LoginCodeReadiness::class,
        ],
        // Task 5.1 exact-one transactions may use the pinned CynosDB service,
        // but never the application's per-statement retry adapter/command. This
        // component uses the same authority through standard Yii primitives.
        'task51CoordinatorDb' => [
            'class' => \yii\db\Connection::class,
            'commandClass' => \yii\db\Command::class,
            'dsn' => 'mysql:host=' . getenv('MYSQL_HOST') . ';dbname=' . getenv('MYSQL_DB'),
            'username' => getenv('MYSQL_USERNAME'),
            'password' => getenv('MYSQL_PASSWORD'),
            'charset' => 'utf8mb4',
            'enableSlaves' => false,
            'attributes' => [\PDO::ATTR_TIMEOUT => 5],
        ],
        'rateLimiter' => [
            'class' => 'common\components\security\RateLimiter',
            'strategies' => [
                'ip' => ['limit' => 100, 'window' => 60],
                'user' => ['limit' => 1000, 'window' => 3600],
                'login' => ['limit' => 5, 'window' => 900],
            ],
        ],
        // All SN reads/writes use this one primary; no statement retries or replica reads.
        'deviceSnDb' => [
            'class' => \yii\db\Connection::class,
            'commandClass' => \api\modules\v1\components\DeviceSnCommand::class,
            'dsn' => 'mysql:host=' . getenv('MYSQL_HOST') . ';dbname=' . getenv('MYSQL_DB'),
            'username' => getenv('MYSQL_USERNAME'),
            'password' => getenv('MYSQL_PASSWORD'),
            'charset' => 'utf8mb4',
            'enableSlaves' => false,
            'enableLogging' => false,
            'enableProfiling' => false,
            'attributes' => [\PDO::ATTR_TIMEOUT => 5],
        ],
        'deviceSnRateLimiter' => [
            'class' => \common\components\security\RateLimiter::class,
            'keyPrefix' => 'device-sn:rate:',
            'strategies' => [
                'ip' => ['limit' => 600, 'window' => 60],
                'sn' => ['limit' => 30, 'window' => 60],
                'uuid' => ['limit' => 30, 'window' => 60],
            ],
            'storageClass' => \common\components\security\RedisSlidingWindowRateLimiterStorage::class,
            'storageConfig' => ['redisComponent' => 'redis'],
        ],
        // This limiter is intentionally separate from the legacy global
        // rateLimiter. It is lazy until dual/redis login-code issuance is
        // enabled, so database/database mode gains no new Redis dependency.
        'loginCodeIssueRateLimiter' => [
            'class' => 'common\components\security\RateLimiter',
            'keyPrefix' => $loginCodeSettings->prefix() . ':issue-rate:',
            'strategies' => [
                'user-linked-issue' => [
                    'limit' => $loginCodeSettings->issueLimit(),
                    'window' => LoginCodeSettings::ISSUE_WINDOW_SECONDS,
                ],
            ],
            'storageClass' => 'common\components\security\RedisSlidingWindowRateLimiterStorage',
            'storageConfig' => [
                'redisComponent' => 'redis',
            ],
        ],
        'request' => [
            'csrfParam' => '_csrf-api',
            'parsers' => [
                'application/json' => 'yii\web\JsonParser',
            ],
        ],
        'user' => [
            'identityClass' => 'api\modules\v1\models\User',
            'enableAutoLogin' => true,
            'enableSession' => false,
            'loginUrl' => null,
        ],
        'log' => [
            'traceLevel' => 3, //YII_DEBUG ? 3 : 0,
            'targets' => [
                [
                    'class' => 'common\components\security\SafeFileTarget',
                    'levels' => ['info', 'error', 'warning'],
                    // Never append request superglobals: control-plane raw
                    // bodies and custom auth headers must not enter logs.
                    'logVars' => [],
                ],
                [
                    'class' => 'common\components\security\SafeFileTarget',
                    'levels' => ['info'],
                    'categories' => ['mrpp'],
                    'logFile' => '@api/runtime/logs/mrpp.log',
                    'maxFileSize' => 1024 * 2,
                    'maxLogFiles' => 20,
                    'logVars' => [],
                ],
                [
                    'class' => 'common\components\security\SafeFileTarget',
                    'levels' => ['info', 'warning', 'error'],
                    'categories' => ['identity.iamShadowCompare'],
                    'logFile' => 'php://stderr',
                    'enableRotation' => false,
                    'logVars' => [],
                    'exportInterval' => 1,
                    'prefix' => static fn(): string => '',
                ],
                [
                    'class' => 'common\components\security\SafeFileTarget',
                    'levels' => ['info', 'warning', 'error'],
                    'categories' => ['identity.iamAuthzRead'],
                    'logFile' => 'php://stderr',
                    'enableRotation' => false,
                    'logVars' => [],
                    'exportInterval' => 1,
                    'prefix' => static fn(): string => '',
                ],
                [
                    'class' => 'common\components\security\SafeFileTarget',
                    'levels' => ['info', 'warning', 'error'],
                    'categories' => ['identity.iamRoleWriteRoute'],
                    'logFile' => 'php://stderr',
                    'enableRotation' => false,
                    'logVars' => [],
                    'exportInterval' => 1,
                    'prefix' => static fn(): string => '',
                ],
            ],
        ],
        'errorHandler' => [
            'class' => \api\modules\v1\components\ApiErrorHandler::class,
            'errorAction' => 'site/error',
        ],
        'urlManager' => [
            'enablePrettyUrl' => true,
            'enableStrictParsing' => true,
            'showScriptName' => false,
            'rules' => [
                // 健康检查路由（无需认证）
                'GET health' => 'health/index',
                'GET v1/experience-spaces' => 'v1/experience-space/index',
                'POST v1/experience-spaces' => 'v1/experience-space/create',
                'GET v1/experience-spaces/published-scenes' => 'v1/experience-space/published-scenes',
                'GET v1/experience-spaces/<id:\d+>' => 'v1/experience-space/view',
                'PUT v1/experience-spaces/<id:\d+>' => 'v1/experience-space/update',
                'GET v1/experience-spaces/<id:\d+>/manifest' => 'v1/experience-space/manifest',
                'POST v1/experience-spaces/<id:\d+>/publish' => 'v1/experience-space/publish',
                'GET v1/experience-spaces/<id:\d+>/versions' => 'v1/experience-space/versions',
                'POST v1/experience-spaces/<id:\d+>/rollback' => 'v1/experience-space/rollback',
                'POST v1/experience-spaces/<id:\d+>/unpublish' => 'v1/experience-space/unpublish',
                'POST v1/experience-spaces/<id:\d+>/credential' => 'v1/experience-space/credential',
                'DELETE v1/experience-spaces/<id:\d+>/credential' => 'v1/experience-space/revoke-credential',
                'DELETE v1/experience-spaces/<id:\d+>' => 'v1/experience-space/delete',
                'GET v1/experience-spaces/<id:\d+>/runtime' => 'v1/experience-space/runtime',
                'OPTIONS v1/experience-spaces' => 'v1/experience-space/options',
                'OPTIONS v1/experience-spaces/published-scenes' => 'v1/experience-space/options',
                'OPTIONS v1/experience-spaces/<id:\d+>' => 'v1/experience-space/options',
                'OPTIONS v1/experience-spaces/<id:\d+>/manifest' => 'v1/experience-space/options',
                'OPTIONS v1/experience-spaces/<id:\d+>/publish' => 'v1/experience-space/options',
                'OPTIONS v1/experience-spaces/<id:\d+>/versions' => 'v1/experience-space/options',
                'OPTIONS v1/experience-spaces/<id:\d+>/rollback' => 'v1/experience-space/options',
                'OPTIONS v1/experience-spaces/<id:\d+>/unpublish' => 'v1/experience-space/options',
                'OPTIONS v1/experience-spaces/<id:\d+>/credential' => 'v1/experience-space/options',
                'OPTIONS v1/experience-spaces/<id:\d+>/runtime' => 'v1/experience-space/options',
                'GET v1/subtitles' => 'v1/subtitle/index',
                'POST v1/subtitles' => 'v1/subtitle/create',
                'POST v1/subtitles/prepare' => 'v1/subtitle/prepare',
                'OPTIONS v1/subtitles/prepare' => 'v1/subtitle/options',
                'GET v1/subtitles/<id:\d+>' => 'v1/subtitle/view',
                'PUT v1/subtitles/<id:\d+>' => 'v1/subtitle/update',
                'OPTIONS v1/subtitles' => 'v1/subtitle/options',
                'OPTIONS v1/subtitles/<id:\d+>' => 'v1/subtitle/options',
                'GET v1/resources/<id:\d+>/subtitle' => 'v1/subtitle/binding',
                'POST v1/resources/<id:\d+>/subtitle' => 'v1/subtitle/upload-bound',
                'PUT v1/resources/<id:\d+>/subtitle' => 'v1/subtitle/set-binding',
                'OPTIONS v1/resources/<id:\d+>/subtitle' => 'v1/subtitle/options',
                'GET v1/verses/<verseId:\d+>/snapshot/subtitles/<fileId:\d+>' => 'v1/subtitle/snapshot-file',
                'OPTIONS v1/verses/<verseId:\d+>/snapshot/subtitles/<fileId:\d+>' => 'v1/subtitle/options',
                'HEAD health' => 'health/index',
                'GET storage/<bucket>/<key:.+>' => 'storage/file',
                'HEAD storage/<bucket>/<key:.+>' => 'storage/file',
                
                // Swagger API 文档路由
                'GET swagger' => 'swagger/index',
                'GET swagger/json-schema' => 'swagger/json-schema',

                [
                    'pattern' => 'apple-app-site-association',
                    'route' => 'site/apple-app-site-association',
                    'suffix' => ''
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/plugin',
                    'pluralize' => false,
                    'only' => ['verify-token', 'send-email'],
                    'extraPatterns' => [
                        'GET verify-token' => 'verify-token',
                        'POST send-email' => 'send-email',
                    ],
                ],
                'POST v1/task51/stage-b/issue' => 'v1/task51-stage-b/issue',
                'POST v1/task51/stage-b/claim' => 'v1/task51-stage-b/claim',
                'POST v1/task51/stage-b/consume' => 'v1/task51-stage-b/consume',
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/plugin-ar-slam-localization',
                    'pluralize' => false,
                    'only' => ['bindings', 'create-bindings', 'delete-binding'],
                    'extraPatterns' => [
                        'GET bindings' => 'bindings',
                        'POST bindings' => 'create-bindings',
                        'DELETE bindings/<verseId:\d+>' => 'delete-binding',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/plugin-user',
                    'pluralize' => false,
                    'only' => [
                        'me', 'users', 'create-user', 'update-user', 'delete-user', 'change-role',
                        'invitations', 'create-invitation', 'delete-invitation',
                        'check-invitation', 'invitation-records',
                        'register-send-code', 'register',
                        'batch-create-users',
                    ],
                    'extraPatterns' => [
                        'GET me' => 'me',
                        'GET users' => 'users',
                        'POST create-user' => 'create-user',
                        'POST update-user' => 'update-user',
                        'POST delete-user' => 'delete-user',
                        'POST change-role' => 'change-role',
                        'GET invitations' => 'invitations',
                        'POST create-invitation' => 'create-invitation',
                        'POST delete-invitation' => 'delete-invitation',
                        'GET check-invitation' => 'check-invitation',
                        'GET invitation-records' => 'invitation-records',
                        'POST register-send-code' => 'register-send-code',
                        'POST register' => 'register',
                        'POST batch-create-users' => 'batch-create-users',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/plugin-campus',
                    'pluralize' => false,
                    'only' => [
                        'users',
                        'password',
                        'clear-content-preview',
                        'clear-content',
                        'import-scene-zip',
                        'upload-resource',
                    ],
                    'extraPatterns' => [
                        'GET users' => 'users',
                        'POST users/password' => 'password',
                        'POST users/clear-content-preview' => 'clear-content-preview',
                        'POST users/clear-content' => 'clear-content',
                        'POST users/import-scene-zip' => 'import-scene-zip',
                        'POST users/upload-resource' => 'upload-resource',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/organization',
                    'pluralize' => false,
                    'only' => ['list', 'create', 'update', 'bind-user', 'unbind-user'],
                    'extraPatterns' => [
                        'GET list' => 'list',
                        'POST create' => 'create',
                        'POST update' => 'update',
                        'POST bind-user' => 'bind-user',
                        'POST unbind-user' => 'unbind-user',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/tencent-cloud',
                    'extraPatterns' => [
                        'GET token' => 'token',
                   //     'GET store' => 'store',
                        'GET cloud' => 'cloud',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/tencent-cloud',
                    'pluralize' => false,
                    'extraPatterns' => [
                        'GET token' => 'token',
                        //'GET store' => 'store',
                        'GET cloud' => 'cloud',
                        'GET public-token' => 'public-token',
                    ],
                ],
                
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/user',
                    'pluralize' => false,
                    'extraPatterns' => [
                        'PUT update' => 'update',
                        'GET get-data' => 'info',
                        'GET info' => 'info',
                        'GET creation' => 'creation',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/phototype',
                    'pluralize' => true,
                    'extraPatterns' => [
                        'GET by-type' => 'by-type',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/wechat',
                    'pluralize' => false,
                    'extraPatterns' => [
                        'GET qrcode' => 'qrcode',
                        'GET refresh' => 'refresh',
                        'POST register' => 'register',
                        'POST login' => 'login',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/auth',
                    'pluralize' => false,
                    'extraPatterns' => [
                        'POST login' => 'login',
                        // Retired device authentication endpoints return 410; Unity uses y1.
                        'POST sn-activate' => 'sn-activate',
                        'POST sn-login' => 'sn-login',
                        'POST refresh' => 'refresh',
                        'POST logout' => 'logout',
                        'DELETE logout' => 'logout',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/plugin-sn',
                    'pluralize' => false,
                    'patterns' => [
                        'GET,HEAD' => 'index',
                        'GET,HEAD access' => 'access',
                        'GET,HEAD accounts' => 'accounts',
                        'POST generate' => 'generate',
                        'POST export' => 'export',
                        'GET,HEAD <id:\d+>' => 'view',
                        'PATCH <id:\d+>' => 'update',
                        'POST <id:\d+>/reveal' => 'reveal',
                        'OPTIONS <path:.*>' => 'options',
                        'OPTIONS' => 'options',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/internal-identity',
                    'pluralize' => false,
                    'extraPatterns' => [
                        'POST revoke-sessions' => 'revoke-sessions',
                        'POST iam-shadow/user-info-probe' => 'iam-shadow-user-info-probe',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/email',
                    'pluralize' => false,
                    'extraPatterns' => [
                        'POST send-verification' => 'send-verification',
                        'POST verify' => 'verify',
                        'POST send-change-confirmation' => 'send-change-confirmation',
                        'POST verify-change-confirmation' => 'verify-change-confirmation',
                        'POST unbind' => 'unbind',
                        'GET cooldown' => 'cooldown',
                        'GET test' => 'test',
                        'GET status' => 'status',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/password',
                    'pluralize' => false,
                    'extraPatterns' => [
                        'POST request-reset' => 'request-reset',
                        'POST verify-code' => 'verify-code',
                        'POST reset' => 'reset',
                        'POST change' => 'change',
                    ],
                ],
              
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/upload',
                    'pluralize' => false,
                    'extraPatterns' => [
                        'POST file' => 'file',
                        'HEAD file' => 'file',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/tools',
                    'pluralize' => false,
                    'extraPatterns' => [
                        'GET user-linked/status' => 'user-linked-status',
                        'GET user-linked' => 'user-linked',
                    ],
                ],
                /*
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => ['project', 'user', 'resource'],
                ],*/
                [
                    'class' => 'yii\rest\UrlRule',
                    'pluralize' => false,
                    'controller' => [
                        'v1/verse-tags',
                    ],
                    'extraPatterns' => [
                        'POST remove' => 'remove',
                    ],
                ],

                [
                    'class' => 'yii\rest\UrlRule',
                    'pluralize' => false,
                    'controller' => [
                        'v1/system',
                    ],
                    'extraPatterns' => [
                        'GET test' => 'test',
                        'GET deployment' => 'deployment',
                        'POST upgrade' => 'upgrade',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => [
                        'v1/meta',
                        'v1/prefab',
                        'v1/file',
                        'v1/resource',
                        'v1/space',
                        'v1/tags',
                        'v1/token',
                        'v1/verse-space',
                        'v1/group-verse',
                    ],
                ],
                /*
                [
                    'class' => 'yii\rest\UrlRule',
                    'pluralize' => false,
                    'controller' => [
                        'v1/edu-school',
                        'v1/edu-teacher',
                        'v1/edu-class',
                        'v1/edu-student',
                        'v1/group',
                        'v1/group-verse',
                    ],
                ],*/
                [
                    'class' => 'yii\rest\UrlRule',
                    'pluralize' => false,
                    'controller' => 'v1/edu-school',
                    'extraPatterns' => [
                        'GET principal' => 'principal',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'pluralize' => false,
                    'controller' => 'v1/edu-class',
                    'extraPatterns' => [
                        'GET by-teacher' => 'by-teacher',
                        'GET by-student' => 'by-student',
                        'GET teacher-me' => 'teacher-me',
                        'POST {id}/teacher' => 'teacher',
                        'DELETE {id}/teacher' => 'remove-teacher',
                        'GET {id}/groups' => 'get-groups',
                        'POST {id}/group' => 'create-group',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'pluralize' => false,
                    'controller' => 'v1/group',
                    'extraPatterns' => [
                        'POST join' => 'join',
                        'POST {id}/join' => 'join',
                        'POST {id}/leave' => 'leave',
                        'GET {id}/verses' => 'get-verses',
                        'POST {id}/verse' => 'create-verse',
                        'DELETE {id}/verse/{verseId}' => 'delete-verse',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'pluralize' => false,
                    'controller' => 'v1/edu-student',
                    'extraPatterns' => [
                        'GET me' => 'me',
                        'POST join' => 'join',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'pluralize' => false,
                    'controller' => 'v1/edu-teacher',
                    'extraPatterns' => [
                        'GET me' => 'me',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'pluralize' => false,
                    'controller' => 'v1/domain',
                    'extraPatterns' => [
                        'GET info' => 'info',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/scene-package',
                    'pluralize' => false,
                    'extraPatterns' => [
                        'GET verses/<id:\d+>/export' => 'export',
                        'GET verses/<id:\d+>/export-zip' => 'export-zip',
                        'POST verses/import' => 'import',
                        'POST verses/import-zip' => 'import-zip',
                    ],
                    'tokens' => [],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/authoring-task',
                    'tokens' => ['{id}' => '<id:[0-9a-fA-F-]+>'],
                    'only' => ['index', 'view', 'create', 'claim', 'checkpoint', 'options'],
                    'extraPatterns' => [
                        'POST {id}/claim' => 'claim',
                        'OPTIONS {id}/claim' => 'options',
                        'OPTIONS {id}/checkpoint' => 'options',
                        'PUT {id}/checkpoint' => 'checkpoint',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/verse',
                    'extraPatterns' => [
                        'GET public' => 'public',
                        'GET,HEAD organization' => 'organization',
                        'OPTIONS organization' => 'options',
                        'GET,HEAD organization/{id}' => 'organization-scene',
                        'OPTIONS organization/{id}' => 'options',
                        'GET,HEAD all' => 'all',
                        'OPTIONS all' => 'options',
                        'GET,HEAD all/{id}' => 'all-scene',
                        'OPTIONS all/{id}' => 'options',
                        'GET by-property' => 'by-property',
                        'OPTIONS by-property' => 'options',
                        'GET by-property/{id}' => 'by-property-scene',
                        'OPTIONS by-property/{id}' => 'options',
                        'GET global-property-options' => 'global-property-options',
                        'OPTIONS global-property-options' => 'options',
                        'PUT code' => 'update-code',
                        'PUT {id}/code' => 'update-code',
                        'GET {id}/properties' => 'properties',
                        'GET {id}/property-options' => 'property-options',
                        'OPTIONS {id}/property-options' => 'options',
                        'POST {id}/properties' => 'add-property',
                        'OPTIONS {id}/properties' => 'options',
                        'DELETE {id}/properties/<propertyId:\d+>' => 'remove-property',
                        'OPTIONS {id}/properties/<propertyId:\d+>' => 'options',
                        'GET {id}/properties/<propertyId:\d+>/usage' => 'property-usage',
                        'OPTIONS {id}/properties/<propertyId:\d+>/usage' => 'options',
                        'DELETE {id}/properties/<propertyId:\d+>/global' => 'delete-property-globally',
                        'OPTIONS {id}/properties/<propertyId:\d+>/global' => 'options',
                        'POST {id}/tag' => 'add-tag',
                        'DELETE {id}/tag' => 'remove-tag',
                        'POST {id}/take-photo' => 'take-photo',
                        'GET {id}/publication' => 'publication',
                        'GET {id}/publications' => 'publications',
                        'GET {id}/publications/<publicationVersionId:[0-9a-fA-F-]+>' => 'publication-version',
                        'GET {id}/operations/<operationId:[0-9a-fA-F-]+>' => 'operation',
                        'GET create-operations' => 'create-operation',
                        'OPTIONS create-operations' => 'options',
                        'GET create-operations/<receiptOperationId:[0-9a-fA-F-]+>' => 'create-operation',
                        'OPTIONS create-operations/<receiptOperationId:[0-9a-fA-F-]+>' => 'options',
                    ],
                ],
                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/meta',
                    'extraPatterns' => [
                        // 'PUT code' => 'update-code',
                        'PUT {id}/code' => 'update-code',
                        'GET {id}/operations/<operationId:[0-9a-fA-F-]+>' => 'operation',
                        'GET create-operations' => 'create-operation',
                        'OPTIONS create-operations' => 'options',
                        'GET create-operations/<receiptOperationId:[0-9a-fA-F-]+>' => 'create-operation',
                        'OPTIONS create-operations/<receiptOperationId:[0-9a-fA-F-]+>' => 'options',
                    ],
                ],

                [
                    'class' => 'yii\rest\UrlRule',
                    'controller' => 'v1/person',
                    'extraPatterns' => [
                        'PUT auth' => 'auth',
                    ],
                ],
/*
                [
                    'class' => 'yii\rest\UrlRule',
                    'pluralize' => false,
                    'controller' => 'v1/site',
                    'extraPatterns' => [
                        'POST login' => 'login',
                        'GET test' => 'test',
                        'POST test' => 'test',
                        'POST apple-id' => 'apple-id',
                        'POST apple-id-link' => 'apple-id-link',
                        'POST apple-id-create' => 'apple-id-create',
                    ],
                ],*/
            ],

        ],
        'authManager' => [
            'class' => 'yii\rbac\DbManager',
        ],

    ],

    /*,
    'as access' => [
    'class' => 'mdm\admin\components\AccessControl',
    'allowActions' => [
    'site/*',
    'resource/*',
    'resource/*',
    //    'v1/user/get-data'
    
    ],
    ],*/
    'params' => $params,
];
