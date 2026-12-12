<?php

namespace tests\unit\controllers;

use api\modules\v1\controllers\ExperienceSpaceController;
use PHPUnit\Framework\TestCase;
use Yii;
use yii\base\Component;
use yii\base\Module;
use yii\db\Connection;
use yii\web\ConflictHttpException;
use yii\web\GoneHttpException;
use yii\web\NotFoundHttpException;
use yii\web\Request;
use yii\web\Response;
use yii\web\UnauthorizedHttpException;
use yii\web\UnprocessableEntityHttpException;

final class ExperienceSpaceControllerTest extends TestCase
{
    private array $original = [];
    private ExperienceSpaceController $controller;

    protected function setUp(): void
    {
        parent::setUp();
        foreach (['db', 'user', 'authManager', 'request', 'response'] as $name) {
            $this->original[$name] = Yii::$app->get($name, false);
        }

        Yii::$app->set('db', new Connection(['dsn' => 'sqlite::memory:']));
        Yii::$app->set('user', new class extends Component {
            public int $id = 42;
        });
        Yii::$app->set('request', new Request());
        Yii::$app->set('response', new Response());
        Yii::$app->set('authManager', new class extends Component {
            public array $roles = [];
            public function getRolesByUser(int $id): array
            {
                return $this->roles;
            }
        });
        $db = Yii::$app->db;
        $db->createCommand('PRAGMA foreign_keys = ON')->execute();
        $db->createCommand()->createTable('{{%user}}', ['id' => 'pk'])->execute();
        $db->createCommand()->batchInsert('{{%user}}', ['id'], [[42], [99]])->execute();
        $db->createCommand()->createTable('{{%auth_item}}', [
            'name' => 'string not null primary key', 'type' => 'integer not null',
            'description' => 'text', 'created_at' => 'integer', 'updated_at' => 'integer',
        ])->execute();
        $db->createCommand()->createTable('{{%auth_item_child}}', [
            'parent' => 'string not null', 'child' => 'string not null',
            'PRIMARY KEY (parent, child)',
            'FOREIGN KEY (parent) REFERENCES auth_item (name)',
            'FOREIGN KEY (child) REFERENCES auth_item (name)',
        ])->execute();
        $db->createCommand()->insert('{{%auth_item}}', ['name' => '基础操作', 'type' => 2])->execute();
        require_once dirname(__DIR__, 3) . '/console/migrations/m261212_031100_create_experience_space.php';
        require_once dirname(__DIR__, 3) . '/console/migrations/m261213_013000_publish_experience_space.php';
        ob_start();
        try {
            (new \m261212_031100_create_experience_space())->safeUp();
            (new \m261213_013000_publish_experience_space())->safeUp();
        } finally {
            ob_end_clean();
        }
        $db->createCommand()->createTable('{{%verse}}', [
            'id' => 'pk', 'name' => 'string not null', 'author_id' => 'integer not null',
        ])->execute();
        $db->createCommand()->batchInsert('{{%verse}}', ['id', 'name', 'author_id'], [
            [1, '我的场景', 42],
            [2, '公开场景', 99],
            [3, '他人的私有场景', 99],
            [4, '未发布场景', 42],
            [5, '协作场景', 99],
        ])->execute();
        $db->createCommand()->createTable('{{%snapshot}}', ['id' => 'pk', 'verse_id' => 'integer not null'])->execute();
        $db->createCommand()->batchInsert('{{%snapshot}}', ['id', 'verse_id'], [[101, 1], [102, 2], [103, 3], [105, 5]])->execute();
        $db->createCommand()->createTable('{{%property}}', ['id' => 'pk', 'key' => 'string not null'])->execute();
        $db->createCommand()->insert('{{%property}}', ['id' => 1, 'key' => 'public'])->execute();
        $db->createCommand()->createTable('{{%verse_property}}', [
            'verse_id' => 'integer not null', 'property_id' => 'integer not null',
        ])->execute();
        $db->createCommand()->insert('{{%verse_property}}', ['verse_id' => 2, 'property_id' => 1])->execute();
        $db->createCommand()->createTable('{{%group_user}}', ['group_id' => 'integer not null', 'user_id' => 'integer not null'])->execute();
        $db->createCommand()->createTable('{{%group_verse}}', ['group_id' => 'integer not null', 'verse_id' => 'integer not null'])->execute();
        $db->createCommand()->insert('{{%group_user}}', ['group_id' => 1, 'user_id' => 42])->execute();
        $db->createCommand()->insert('{{%group_verse}}', ['group_id' => 1, 'verse_id' => 5])->execute();
        $db->createCommand()->createTable('{{%organization}}', ['id' => 'pk'])->execute();
        $db->createCommand()->createTable('{{%user_organization}}', ['organization_id' => 'integer not null', 'user_id' => 'integer not null'])->execute();
        $db->createCommand()->insert('{{%organization}}', ['id' => 1])->execute();
        $db->createCommand()->batchInsert('{{%user_organization}}', ['organization_id', 'user_id'], [[1, 42], [1, 99]])->execute();

        $this->controller = new ExperienceSpaceController('experience-space', new Module('v1'));
    }

    protected function tearDown(): void
    {
        Yii::$app->db->close();
        foreach ($this->original as $name => $component) {
            Yii::$app->set($name, $component);
        }
        parent::tearDown();
    }

    public function testOnlyPreflightAndDeviceReadSkipJwtAndAllAuthorRoutesHavePermissions(): void
    {
        $behaviors = $this->controller->behaviors();
        self::assertSame(\yii\filters\auth\CompositeAuth::class, $behaviors['authenticator']['class']);
        self::assertSame(\bizley\jwt\JwtHttpBearerAuth::class, $behaviors['authenticator']['authMethods'][0]['class']);
        self::assertSame(['options', 'runtime'], $behaviors['authenticator']['except']);
        self::assertSame(\mdm\admin\components\AccessControl::class, $behaviors['access']['class']);
        self::assertSame(['options', 'runtime'], $behaviors['access']['allowActions']);
        $grants = (new \yii\db\Query())->select('child')->from('{{%auth_item_child}}')
            ->where(['parent' => '基础操作'])->column();
        self::assertEqualsCanonicalizing([
            '@restful/v1/experience-space/index',
            '@restful/v1/experience-space/view',
            '@restful/v1/experience-space/create',
            '@restful/v1/experience-space/update',
            '@restful/v1/experience-space/published-scenes',
            '@restful/v1/experience-space/manifest',
            '@restful/v1/experience-space/publish',
            '@restful/v1/experience-space/versions',
            '@restful/v1/experience-space/rollback',
            '@restful/v1/experience-space/unpublish',
            '@restful/v1/experience-space/credential',
            '@restful/v1/experience-space/revoke-credential',
            '@restful/v1/experience-space/delete',
        ], $grants);
        $this->controller->actionOptions();
        self::assertSame(204, Yii::$app->response->statusCode);
    }

    public function testListingsIncludeOnlyViewablePublishedScenesAndPageAfterFiltering(): void
    {
        Yii::$app->request->setQueryParams(['per-page' => 2]);
        $first = $this->controller->actionPublishedScenes(1, '场景');
        $second = $this->controller->actionPublishedScenes(2, '场景');

        self::assertSame(3, $first['total']);
        self::assertSame([5, 2], array_column($first['items'], 'id'));
        self::assertSame([1], array_column($second['items'], 'id'));
        self::assertSame([2], array_column($this->controller->actionPublishedScenes(1, '2')['items'], 'id'));
        self::assertSame([], $this->controller->actionPublishedScenes(1, '3')['items']);

        Yii::$app->authManager->roles = ['manager' => true];
        self::assertSame(4, $this->controller->actionPublishedScenes(1)['total']);
    }

    public function testSaveReadUpdateAndExportResolvePublishedProgrammeIds(): void
    {
        $slam = $this->point('entrance', 1, ['type' => 'slam', 'regionId' => 'Museum', 'pointId' => 'A']);
        $image = $this->point('poster', 2, ['type' => 'image', 'imageName' => 'poster']);
        $voice = $this->point('guide', 5, ['type' => 'voice', 'phrase' => '开始讲解', 'pinyin' => 'KAI   SHI JIANG JIE']);
        $voice['exit'] = ['type' => 'leave-area', 'center' => [0, 0, 0], 'size' => [3, 3, 3], 'delaySeconds' => 5];

        Yii::$app->request->setBodyParams(['name' => ' 文旅空间 ', 'points' => [$slam, $image, $voice]]);
        $created = $this->controller->actionCreate();
        self::assertSame(201, Yii::$app->response->statusCode);
        self::assertSame('文旅空间', $created['name']);
        self::assertSame('kai shi jiang jie', $created['points'][2]['trigger']['pinyin']);
        self::assertSame($created, $this->controller->actionView($created['id']));
        self::assertSame(3, $this->controller->actionIndex()['items'][0]['pointCount']);

        Yii::$app->request->setBodyParams(['name' => '施工路线', 'points' => [$voice, $image]]);
        $this->controller->actionUpdate($created['id']);
        Yii::$app->response->format = Response::FORMAT_XML;
        $manifest = $this->controller->actionManifest($created['id']);
        self::assertSame(Response::FORMAT_JSON, Yii::$app->response->format);
        self::assertSame('attachment; filename="space-' . $created['id'] . '.json"', Yii::$app->response->headers->get('Content-Disposition'));
        self::assertSame(1, $manifest['schemaVersion']);
        self::assertSame($created['id'], $manifest['spaceId']);
        self::assertSame('施工路线', $manifest['name']);
        self::assertSame(1, $manifest['maxActiveScenes']);
        self::assertSame([105, 102], array_column($manifest['points'], 'programmeId'));
        self::assertSame(['guide', 'poster'], array_column($manifest['points'], 'id'));
    }

    public function testCannotReadOrExportAnotherAuthorsSpace(): void
    {
        Yii::$app->request->setBodyParams(['name' => '空间', 'points' => [
            $this->point('entry', 2, ['type' => 'image', 'imageName' => 'entry']),
        ]]);
        $created = $this->controller->actionCreate();
        Yii::$app->user->id = 99;

        self::assertSame([], $this->controller->actionIndex()['items']);
        $this->expectException(NotFoundHttpException::class);
        $this->controller->actionManifest($created['id']);
    }

    public function testCannotReferenceHiddenOrUnpublishedScenes(): void
    {
        foreach ([3, 4] as $scene) {
            Yii::$app->request->setBodyParams(['name' => '空间', 'points' => [
                $this->point('entry', $scene, ['type' => 'image', 'imageName' => 'entry']),
            ]]);
            try {
                $this->controller->actionCreate();
                self::fail('Expected rejection for an unavailable scene');
            } catch (UnprocessableEntityHttpException) {
                self::assertSame(0, $this->controller->actionIndex()['total']);
            }
        }
    }

    public function testExportRejectsSceneThatIsNoLongerPublished(): void
    {
        Yii::$app->request->setBodyParams(['name' => '空间', 'points' => [
            $this->point('entry', 1, ['type' => 'image', 'imageName' => 'entry']),
        ]]);
        $created = $this->controller->actionCreate();
        Yii::$app->db->createCommand()->delete('{{%snapshot}}', ['verse_id' => 1])->execute();

        $this->expectException(UnprocessableEntityHttpException::class);
        $this->controller->actionManifest($created['id']);
    }

    public function testRejectsDuplicateTriggersAndInvalidAreaWithoutSaving(): void
    {
        $first = $this->point('entry', 1, ['type' => 'image', 'imageName' => 'entry']);
        $second = $first;
        $second['id'] = 'other';
        $invalidArea = $first;
        $invalidArea['exit'] = ['type' => 'leave-area', 'center' => [0, 0, 0], 'size' => [3, 0, 3], 'delaySeconds' => 5];

        $voice = $this->point('voice', 1, ['type' => 'voice', 'phrase' => '开始', 'pinyin' => 'kai shi']);
        $homophone = $this->point('homophone', 2, ['type' => 'voice', 'phrase' => '开使', 'pinyin' => 'KAI   SHI']);
        $differentPronunciation = $this->point('different', 2, ['type' => 'voice', 'phrase' => '开始', 'pinyin' => 'kai si']);
        $invalidSets = [[$first, $second], [$first, $first], [$invalidArea], [],
            [$voice, $homophone], [$voice, $differentPronunciation]];
        foreach ($invalidSets as $points) {
            Yii::$app->request->setBodyParams(['name' => '空间', 'points' => $points]);
            try {
                $this->controller->actionCreate();
                self::fail('Expected invalid configuration to be rejected');
            } catch (UnprocessableEntityHttpException) {
                self::assertSame(0, $this->controller->actionIndex()['total']);
            }
        }
    }

    public function testPublishedConfigurationSurvivesDraftEditsAndRollbackIsVersioned(): void
    {
        $body = ['name' => '南门', 'points' => [
            $this->point('a', 1, ['type' => 'image', 'imageName' => 'GoldenTrumpet']),
        ]];
        $request = Yii::$app->request;
        $request->setBodyParams($body);
        $draft = $this->controller->actionCreate();
        $id = $draft['id'];
        self::assertNull($draft['publishedVersion']);
        self::assertFalse($draft['hasCredential']);
        $token = $this->controller->actionCredential($id)['token'];
        $request->headers->set('X-Space-Token', $token);
        $this->rejects(GoneHttpException::class, fn () => $this->controller->actionRuntime($id));
        $request->setBodyParams(['revision' => 1]);
        $first = $this->controller->actionPublish($id);
        self::assertSame(1, $first['publishedVersion']);
        self::assertTrue($first['hasCredential']);
        self::assertStringNotContainsString($token, json_encode($first));
        self::assertNotSame($token, Yii::$app->db->createCommand('SELECT device_token_hash FROM experience_space')->queryScalar());
        $this->rejects(ConflictHttpException::class, fn () => $this->controller->actionDelete($id));

        $body['name'] = '北门';
        $body['points'][0]['verseId'] = 2;
        $request->setBodyParams($body + ['revision' => 1]);
        self::assertSame(2, $this->controller->actionUpdate($id)['revision']);
        $this->rejects(ConflictHttpException::class, fn () => $this->controller->actionUpdate($id));
        $this->rejects(ConflictHttpException::class, fn () => $this->controller->actionPublish($id));
        $current = $this->controller->actionRuntime($id);
        self::assertSame('南门', $current['name']);
        self::assertSame(101, $current['points'][0]['programmeId']);
        self::assertSame([], $current['slamMaps']);
        self::assertSame('private, no-store', Yii::$app->response->headers->get('Cache-Control'));

        $request->setBodyParams(['revision' => 2]);
        $this->controller->actionPublish($id);
        self::assertSame(102, $this->controller->actionRuntime($id)['points'][0]['programmeId']);
        $request->setBodyParams(['version' => 1]);
        $restored = $this->controller->actionRollback($id);
        self::assertSame('北门', $restored['name']);
        self::assertSame(1, $restored['publishedRevision']);
        self::assertSame(3, $restored['publishedVersion']);
        $current['version'] = 3;
        self::assertSame($current, $this->controller->actionRuntime($id));
        self::assertSame([3, 2, 1], array_column($this->controller->actionVersions($id)['items'], 'version'));
        self::assertSame(3, $this->controller->actionIndex()['items'][0]['publishedVersion']);

        $this->controller->actionUnpublish($id);
        $this->rejects(GoneHttpException::class, fn () => $this->controller->actionRuntime($id));
        $this->controller->actionDelete($id);
        self::assertSame(204, Yii::$app->response->statusCode);
        self::assertSame(0, (int) Yii::$app->db->createCommand('SELECT COUNT(*) FROM experience_space_version')->queryScalar());
    }

    public function testCredentialIsReadOnlyScopedAndRevocableAndScenePermissionsAreRechecked(): void
    {
        $request = Yii::$app->request;
        $request->setBodyParams(['name' => '展项', 'points' => [
            $this->point('a', 2, ['type' => 'voice', 'phrase' => '开始', 'pinyin' => 'kai shi']),
        ]]);
        $id = $this->controller->actionCreate()['id'];
        $other = $this->controller->actionCreate()['id'];
        $request->setBodyParams(['revision' => 1]);
        $this->controller->actionPublish($id);
        $this->controller->actionPublish($other);
        $this->rejects(UnauthorizedHttpException::class, fn () => $this->controller->actionRuntime($id));
        $request->headers->set('X-Space-Token', $this->controller->actionCredential($id)['token']);
        $this->rejects(UnauthorizedHttpException::class, fn () => $this->controller->actionRuntime($other));
        $new = $this->controller->actionCredential($id)['token'];
        $this->rejects(UnauthorizedHttpException::class, fn () => $this->controller->actionRuntime($id));
        $request->headers->set('X-Space-Token', $new);
        Yii::$app->user->id = 99;
        self::assertSame(1, $this->controller->actionRuntime($id)['version']);
        foreach (['actionPublish', 'actionVersions', 'actionRollback', 'actionCredential',
            'actionRevokeCredential', 'actionDelete', 'actionUnpublish'] as $method) {
            $this->rejects(NotFoundHttpException::class, fn () => $this->controller->$method($id));
        }
        Yii::$app->db->createCommand()->delete('{{%verse_property}}')->execute();
        $this->rejects(UnprocessableEntityHttpException::class, fn () => $this->controller->actionRuntime($id));
        Yii::$app->user->id = 42;
        $this->controller->actionRevokeCredential($id);
        $this->rejects(UnauthorizedHttpException::class, fn () => $this->controller->actionRuntime($id));
    }

    public function testSlamCalibrationOwnershipBindingsAndAssetChanges(): void
    {
        $db = Yii::$app->db;
        $db->createCommand()->createTable('space', [
            'id' => 'pk', 'user_id' => 'integer', 'mesh_id' => 'integer', 'file_id' => 'integer', 'data' => 'text',
        ])->execute();
        $db->createCommand()->createTable('verse_space', ['verse_id' => 'integer', 'space_id' => 'integer'])->execute();
        $db->createCommand()->createTable('file', ['id' => 'pk', 'md5' => 'string'])->execute();
        $db->createCommand()->batchInsert('file', ['id', 'md5'], [[11, 'mesh'], [12, 'map']])->execute();
        $asset = json_encode(['provider' => 'immersal', 'source' => 'ar-slam-localization']);
        $db->createCommand()->batchInsert('space', ['id', 'user_id', 'mesh_id', 'file_id', 'data'], [
            [1, 42, 11, 12, $asset], [2, 42, 11, 12, $asset], [3, 99, 11, 12, $asset],
        ])->execute();
        $body = ['name' => '展馆', 'points' => [
            $this->point('a', 1, ['type' => 'slam', 'regionId' => '154014', 'pointId' => 'A']),
        ]];
        $request = Yii::$app->request;
        $request->setBodyParams($body);
        $id = $this->controller->actionCreate()['id'];
        $request->setBodyParams(['revision' => 1]);
        $this->rejects(UnprocessableEntityHttpException::class, fn () => $this->controller->actionPublish($id));
        $map = [
            'slamSpaceId' => 1, 'regionId' => '154014', 'mapSha256' => str_repeat('a', 64),
            'anchors' => [['pointId' => 'A', 'position' => [1, 2, 3], 'rotation' => [0, 0, 0, 1]]],
        ];
        $unused = array_replace($map, ['regionId' => '154015', 'slamSpaceId' => 2]);
        $invalid = $map;
        $invalid['anchors'][0]['rotation'] = [0, 0, 0, 0];
        foreach ([[$invalid], [$map, $map], [array_replace($map, ['slamSpaceId' => 3])]] as $maps) {
            $request->setBodyParams($body + ['revision' => 1, 'slamMaps' => $maps]);
            $this->rejects(UnprocessableEntityHttpException::class, fn () => $this->controller->actionUpdate($id));
        }
        $db->createCommand()->insert('verse_space', ['verse_id' => 1, 'space_id' => 2])->execute();
        $request->setBodyParams($body + ['revision' => 1, 'slamMaps' => [$map, $unused]]);
        $this->rejects(UnprocessableEntityHttpException::class, fn () => $this->controller->actionUpdate($id));
        $db->createCommand()->update('verse_space', ['space_id' => 1])->execute();
        self::assertSame([$map, $unused], $this->controller->actionUpdate($id)['slamMaps']);
        $request->setBodyParams(['revision' => 2]);
        $this->controller->actionPublish($id);
        $request->headers->set('X-Space-Token', $this->controller->actionCredential($id)['token']);
        self::assertSame([$map], $this->controller->actionRuntime($id)['slamMaps']);
        // Existing Space::beforeValidate() encodes an object before Yii wraps the MySQL JSON value.
        $db->createCommand()->update('space', ['data' => json_encode($asset)], ['id' => 1])->execute();
        self::assertSame([$map], $this->controller->actionRuntime($id)['slamMaps']);
        $db->createCommand()->update('file', ['md5' => 'replaced'], ['id' => 12])->execute();
        $this->rejects(UnprocessableEntityHttpException::class, fn () => $this->controller->actionRuntime($id));
        $this->rejects(UnprocessableEntityHttpException::class, fn () => $this->controller->actionPublish($id));
        self::assertSame(1, $this->controller->actionVersions($id)['total']);
    }

    private function rejects(string $exception, callable $operation): void
    {
        try {
            $operation();
            self::fail("Expected $exception");
        } catch (\yii\web\HttpException $error) {
            self::assertInstanceOf($exception, $error);
        }
    }

    private function point(string $id, int $verseId, array $trigger): array
    {
        return [
            'id' => $id, 'name' => $id, 'verseId' => $verseId, 'trigger' => $trigger,
            'placement' => ['position' => [0, 0, 0], 'eulerAngles' => [0, 0, 0]],
            'exit' => ['type' => 'next-trigger'],
        ];
    }
}
