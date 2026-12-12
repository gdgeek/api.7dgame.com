<?php

namespace tests\unit\controllers;

use api\modules\v1\controllers\ExperienceSpaceController;
use PHPUnit\Framework\TestCase;
use Yii;
use yii\base\Component;
use yii\base\Module;
use yii\db\Connection;
use yii\web\NotFoundHttpException;
use yii\web\Request;
use yii\web\Response;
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
        ob_start();
        try {
            (new \m261212_031100_create_experience_space())->safeUp();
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

    public function testOnlyPreflightSkipsJwtAndAllBusinessRoutesHavePermissions(): void
    {
        $behaviors = $this->controller->behaviors();
        self::assertSame(\yii\filters\auth\CompositeAuth::class, $behaviors['authenticator']['class']);
        self::assertSame(\bizley\jwt\JwtHttpBearerAuth::class, $behaviors['authenticator']['authMethods'][0]['class']);
        self::assertSame(['options'], $behaviors['authenticator']['except']);
        self::assertSame(\mdm\admin\components\AccessControl::class, $behaviors['access']['class']);
        self::assertSame(['options'], $behaviors['access']['allowActions']);
        $grants = (new \yii\db\Query())->select('child')->from('{{%auth_item_child}}')
            ->where(['parent' => '基础操作'])->column();
        self::assertEqualsCanonicalizing([
            '@restful/v1/experience-space/index',
            '@restful/v1/experience-space/view',
            '@restful/v1/experience-space/create',
            '@restful/v1/experience-space/update',
            '@restful/v1/experience-space/published-scenes',
            '@restful/v1/experience-space/manifest',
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

    private function point(string $id, int $verseId, array $trigger): array
    {
        return [
            'id' => $id, 'name' => $id, 'verseId' => $verseId, 'trigger' => $trigger,
            'placement' => ['position' => [0, 0, 0], 'eulerAngles' => [0, 0, 0]],
            'exit' => ['type' => 'next-trigger'],
        ];
    }
}
