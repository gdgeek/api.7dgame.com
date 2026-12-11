<?php

namespace tests\unit\models;

use api\modules\v1\controllers\ResourceController;
use api\modules\v1\models\Meta;
use api\modules\v1\models\Resource;
use api\modules\v1\models\Verse;
use api\modules\v1\services\ScenePackageService;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use Yii;
use yii\base\Component;
use yii\db\Connection;
use yii\db\mysql\ColumnSchema;
use yii\web\Request;
use yii\web\Response;
use yii\web\UnprocessableEntityHttpException;

final class ResourceInitializationTest extends TestCase
{
    private array $originalComponents;

    protected function setUp(): void
    {
        $this->originalComponents = [];
        foreach (['db', 'request', 'response', 'user'] as $component) {
            $this->originalComponents[$component] = Yii::$app->get($component, false);
        }
        Yii::$app->set('db', new Connection(['dsn' => 'sqlite::memory:']));
        Yii::$app->set('request', new Request());
        Yii::$app->set('response', new Response());
        Yii::$app->set('user', new ResourceInitializationUser());

        Yii::$app->db->createCommand('CREATE TABLE user (id INTEGER PRIMARY KEY)')->execute();
        Yii::$app->db->createCommand('CREATE TABLE file (id INTEGER PRIMARY KEY, user_id INTEGER, "key" TEXT)')->execute();
        Yii::$app->db->createCommand('CREATE TABLE resource (
            id INTEGER PRIMARY KEY, name TEXT, type TEXT, info TEXT, file_id INTEGER, image_id INTEGER,
            uuid TEXT, created_at TEXT, author_id INTEGER, updater_id INTEGER
        )')->execute();
        Yii::$app->db->createCommand('CREATE TABLE meta (
            id INTEGER PRIMARY KEY, title TEXT, data TEXT, events TEXT, info TEXT, image_id INTEGER,
            prefab INTEGER, uuid TEXT, created_at TEXT, updated_at TEXT, author_id INTEGER, updater_id INTEGER
        )')->execute();
        Yii::$app->db->createCommand('CREATE TABLE verse (id INTEGER PRIMARY KEY, data TEXT)')->execute();
        Yii::$app->db->createCommand('INSERT INTO user VALUES (42)')->execute();
        Yii::$app->db->createCommand("INSERT INTO file VALUES (1, 42, 'first.png'), (2, 42, 'second.png')")->execute();
    }

    protected function tearDown(): void
    {
        Yii::$app->db->close();
        foreach ($this->originalComponents as $id => $component) {
            Yii::$app->set($id, $component);
        }
    }

    public static function invalidInfo(): iterable
    {
        yield 'picture metadata missing' => ['picture', null];
        yield 'picture size malformed' => ['picture', '{"size":{"x":-1,"y":480}}'];
        yield 'picture metadata wrapped in another JSON string' => ['picture', json_encode('{"size":{"x":640,"y":480}}')];
        yield 'picture size exceeds Unity integer range' => ['picture', '{"size":{"x":2147483648,"y":480}}'];
        yield 'video duration missing' => ['video', '{"size":{"x":640,"y":480}}'];
        yield 'audio metadata missing' => ['audio', null];
        yield 'audio duration is a string' => ['audio', '{"length":"1"}'];
        yield 'model metadata missing' => ['polygen', null];
        yield 'model placeholder with reordered keys' => [
            'polygen',
            '{"center":{"x":0,"y":0,"z":0},"size":{"x":1,"y":1,"z":1},"faces":0,"anim":[],"source":"test"}',
        ];
        yield 'model center missing' => ['polygen', '{"size":{"x":1,"y":1,"z":1}}'];
        yield 'voxel geometry metadata missing' => ['voxel', null];
    }

    #[DataProvider('invalidInfo')]
    public function testCreateRejectsUninitializedResource(string $type, ?string $info): void
    {
        Yii::$app->request->setBodyParams(['name' => '素材', 'type' => $type, 'file_id' => 1, 'info' => $info]);

        $resource = (new ResourceController('resource', Yii::$app))->actionCreate();

        self::assertSame(422, Yii::$app->response->statusCode);
        self::assertNotEmpty($resource->getErrors('info'));
        self::assertSame(0, (int) Resource::find()->count());
    }

    public function testReplacementRequiresMetadataForTheNewFile(): void
    {
        $info = '{"size":{"x":640,"y":480}}';
        $resource = new Resource([
            'name' => '已初始化', 'type' => 'picture', 'file_id' => 1, 'info' => $info, 'uuid' => 'existing-picture',
        ]);
        self::assertTrue($resource->save());

        $controller = new ResourceController('resource', Yii::$app);
        Yii::$app->request->setBodyParams(['file_id' => 2]);
        $updated = $controller->actionUpdate($resource->id);
        self::assertSame(422, Yii::$app->response->statusCode);
        self::assertNotEmpty($updated->getErrors('info'));
        self::assertSame(1, (int) Resource::findOne($resource->id)->file_id);

        Yii::$app->response->setStatusCode(200);
        Yii::$app->request->setBodyParams(['file_id' => 2, 'info' => ['size' => ['x' => 640, 'y' => 480]]]);
        $updated = $controller->actionUpdate($resource->id);
        self::assertSame(200, Yii::$app->response->statusCode);
        self::assertFalse($updated->hasErrors());
        self::assertSame(2, (int) Resource::findOne($resource->id)->file_id);
        self::assertSame(json_decode($info, true), json_decode($updated->info, true));
    }

    public function testLegacyResourceCanBeRenamedAndRepairedButCannotResubmitNullInfo(): void
    {
        Yii::$app->db->createCommand()->insert('resource', [
            'id' => 1, 'type' => 'picture', 'name' => '旧图片', 'file_id' => 1, 'uuid' => 'legacy', 'author_id' => 42,
        ])->execute();
        $controller = new ResourceController('resource', Yii::$app);
        Yii::$app->request->setBodyParams(['name' => '重新命名']);
        self::assertFalse($controller->actionUpdate(1)->hasErrors());
        self::assertSame('重新命名', Resource::findOne(1)->name);

        Yii::$app->request->setBodyParams(['info' => null]);
        self::assertNotEmpty($controller->actionUpdate(1)->getErrors('info'));
        self::assertSame(422, Yii::$app->response->statusCode);

        Yii::$app->request->setBodyParams(['info' => '{"size":{"x":640,"y":480}}']);
        self::assertFalse($controller->actionUpdate(1)->hasErrors());
        self::assertSame('{"size":{"x":640,"y":480}}', Resource::findOne(1)->info);
    }

    public function testSceneImportRollsBackWhenAnyResourceLacksInitialization(): void
    {
        try {
            (new ScenePackageService())->importScene([
                'verse' => [],
                'resourceFileMappings' => [
                    [
                        'name' => '有效图片', 'fileId' => 1, 'type' => 'picture', 'originalUuid' => 'valid',
                        'info' => '{"size":{"x":640,"y":480}}',
                    ],
                    ['name' => '未初始化图片', 'fileId' => 2, 'type' => 'picture', 'originalUuid' => 'invalid'],
                ],
            ]);
            self::fail('Import should reject the resource without metadata');
        } catch (UnprocessableEntityHttpException $error) {
            self::assertStringContainsString('未初始化图片', $error->getMessage());
            self::assertSame(0, (int) Resource::find()->count());
        }
    }

    public function testNewEditorReferencesRequireInitializedResources(): void
    {
        Yii::$app->db->createCommand()->batchInsert('resource', ['id', 'type', 'info'], [
            [1, 'picture', null],
            [2, 'picture', '{"size":{"x":640,"y":480}}'],
        ])->execute();
        $meta = new Meta(['data' => $this->pictureTree(1)]);

        self::assertFalse($meta->validate(['data']));
        self::assertStringContainsString('#1', $meta->getFirstError('data'));

        $meta->data = $this->pictureTree(2);
        self::assertTrue($meta->validate(['data']));
    }

    public function testExistingInvalidPlacementCanBeRetainedOrRemovedButCannotBeDuplicated(): void
    {
        Yii::$app->db->createCommand()->insert('resource', ['id' => 1, 'type' => 'picture'])->execute();
        $meta = new Meta(['data' => $this->pictureTree(1)]);
        $meta->setOldAttributes(['data' => $meta->data]);

        $updatedTree = $this->pictureTree(1);
        $updatedTree['children']['entities'][0]['parameters']['name'] = '更新旧节点';
        $meta->data = $updatedTree;
        self::assertTrue($meta->validate(['data']));

        $meta->data = $this->pictureTree(1, 1);
        self::assertFalse($meta->validate(['data']));

        $meta->data = $this->pictureTree();
        self::assertTrue($meta->validate(['data']));
    }

    public function testSceneRejectsAddingOrCloningAnEntityWithAnUninitializedResource(): void
    {
        Yii::$app->db->createCommand()->batchInsert('resource', ['id', 'type', 'info'], [
            [1, 'picture', null],
            [2, 'picture', '{"size":{"x":640,"y":480}}'],
        ])->execute();
        Yii::$app->db->createCommand()->batchInsert('meta', ['id', 'data'], [
            [11, json_encode($this->pictureTree(1), JSON_THROW_ON_ERROR)],
            [12, json_encode($this->pictureTree(2), JSON_THROW_ON_ERROR)],
        ])->execute();

        $scene = new Verse(['data' => $this->moduleTree(11)]);
        self::assertFalse($scene->validate(['data']));
        self::assertStringContainsString('Resource #1', $scene->getFirstError('data'));

        $scene->setOldAttributes(['data' => json_encode($this->moduleTree(11), JSON_THROW_ON_ERROR)]);
        $scene->data = $this->moduleTree(11, 11);
        self::assertFalse($scene->validate(['data']));

        $scene->data = $this->moduleTree(11, 12);
        self::assertTrue($scene->validate(['data']));

        $scene->data = $this->moduleTree(12);
        self::assertTrue($scene->validate(['data']));

        $scene->data = $this->moduleTree();
        self::assertTrue($scene->validate(['data']));
    }

    public function testPlacementValidationHydratesStoredJsonBeforeCheckingMetadata(): void
    {
        foreach (['resource' => 'info', 'meta' => 'data'] as $table => $attribute) {
            // Reproduce Yii's MySQL JSON hydration without a MySQL server.
            $column = new ColumnSchema();
            $column->name = $attribute;
            $column->dbType = $column->type = 'json';
            Yii::$app->db->getTableSchema($table)->columns[$attribute] = $column;
        }
        $info = '{"size":{"x":640,"y":480}}';
        $tree = json_encode($this->pictureTree(1), JSON_THROW_ON_ERROR);
        Yii::$app->db->createCommand('INSERT INTO resource (id, type, info) VALUES (1, :type, :info)', [
            ':type' => 'picture', ':info' => json_encode($info, JSON_THROW_ON_ERROR),
        ])->execute();
        Yii::$app->db->createCommand('INSERT INTO meta (id, data) VALUES (11, :data)', [
            ':data' => json_encode($tree, JSON_THROW_ON_ERROR),
        ])->execute();

        self::assertTrue((new Meta(['data' => $this->pictureTree(1)]))->validate(['data']));
        self::assertTrue((new Verse(['data' => $this->moduleTree(11)]))->validate(['data']));

        Yii::$app->db->createCommand('UPDATE resource SET info = NULL WHERE id = 1')->execute();
        self::assertFalse((new Verse(['data' => $this->moduleTree(11)]))->validate(['data']));
    }

    private function moduleTree(int ...$metas): array
    {
        return ['children' => ['modules' => array_map(
            static fn (int $id): array => ['type' => 'Module', 'parameters' => ['meta_id' => $id]],
            $metas
        )]];
    }

    private function pictureTree(int ...$resources): array
    {
        return [
            'type' => 'MetaRoot',
            'children' => ['entities' => array_map(
                static fn (int $id): array => ['type' => 'Picture', 'parameters' => ['resource' => $id]],
                $resources
            )],
        ];
    }
}

final class ResourceInitializationUser extends Component
{
    public int $id = 42;
}
