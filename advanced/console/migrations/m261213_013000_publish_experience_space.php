<?php

use yii\db\Migration;

final class m261213_013000_publish_experience_space extends Migration
{
    private const SPACE = '{{%experience_space}}';
    private const VERSION = '{{%experience_space_version}}';
    private const ROUTE = '@restful/v1/experience-space/';
    private const ACTIONS = ['publish', 'versions', 'rollback', 'unpublish', 'credential', 'revoke-credential', 'delete'];

    public function safeUp(): void
    {
        $this->addColumn(self::SPACE, 'revision', $this->integer()->notNull()->defaultValue(1));
        $this->addColumn(self::SPACE, 'published_version', $this->integer());
        $this->addColumn(self::SPACE, 'device_token_hash', $this->string(64));
        $this->addColumn(self::SPACE, 'slam_maps', $this->json());
        $options = $this->db->driverName === 'mysql'
            ? 'CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci ENGINE=InnoDB'
            : null;
        $this->createTable(self::VERSION, [
            'space_id' => $this->integer()->notNull(),
            'version' => $this->integer()->notNull(),
            'revision' => $this->integer()->notNull(),
            'name' => $this->string(120)->notNull(),
            'point_count' => $this->smallInteger()->notNull(),
            'manifest' => $this->json()->notNull(),
            'asset_hashes' => $this->json()->notNull(),
            'published_at' => $this->integer()->notNull(),
            'PRIMARY KEY ([[space_id]], [[version]])',
            'CONSTRAINT [[fk_experience_space_version_space]] FOREIGN KEY ([[space_id]]) REFERENCES {{%experience_space}} ([[id]]) ON DELETE CASCADE',
        ], $options);

        $now = time();
        foreach (self::ACTIONS as $action) {
            $name = self::ROUTE . $action;
            $this->upsert('{{%auth_item}}', [
                'name' => $name, 'type' => 2, 'description' => $name, 'created_at' => $now, 'updated_at' => $now,
            ], false);
            $this->upsert('{{%auth_item_child}}', ['parent' => '基础操作', 'child' => $name], false);
        }
    }

    public function safeDown(): void
    {
        foreach (self::ACTIONS as $action) {
            $name = self::ROUTE . $action;
            $this->delete('{{%auth_item_child}}', ['child' => $name]);
            $this->delete('{{%auth_item}}', ['name' => $name]);
        }
        $this->dropTable(self::VERSION);
        foreach (['slam_maps', 'device_token_hash', 'published_version', 'revision'] as $column) {
            $this->dropColumn(self::SPACE, $column);
        }
    }
}
